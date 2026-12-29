import {
  createContext,
  useContext,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type {
  ButtonProps,
  ButtonTone,
  Dimension,
  GlassViewProps,
  ImageViewProps,
  LabelProps,
  LayoutStyle,
  MobilePluginDefinition,
  MobilePluginSetup,
  ModalSheetProps,
  SafeAreaInsets,
  ScrollViewProps,
  SurfaceStyle,
  TextFieldProps,
  Theme,
  ThemeAppearance,
  ViewProps,
} from "./mobile-sdk.d.ts";

export type {
  ButtonProps,
  ButtonTone,
  Dimension,
  GlassViewProps,
  ImageViewProps,
  LabelProps,
  LayoutStyle,
  MobilePluginDefinition,
  MobilePluginSdk,
  MobilePluginSetup,
  ModalSheetProps,
  SafeAreaInsets,
  ScrollViewProps,
  SurfaceStyle,
  TextFieldProps,
  Theme,
  ThemeAppearance,
  ViewProps,
} from "./mobile-sdk.d.ts";

export const MOBILE_FRAME_WIDTH = 390;
export const MOBILE_FRAME_HEIGHT = 844;
export const MIN_TOUCH_TARGET_DP = 44;

export const DEFAULT_SAFE_AREA_INSETS: SafeAreaInsets = {
  top: 47,
  bottom: 34,
  left: 0,
  right: 0,
};

const SHARED_SPACING = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 } as const;
const SHARED_RADII = { sm: 8, md: 12, lg: 20, pill: 9999 } as const;
const SHARED_TYPOGRAPHY = {
  fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif',
  monoFamily: '"JetBrains Mono", "SF Mono", ui-monospace, monospace',
  caption: 12,
  body: 15,
  subhead: 17,
  title: 22,
  display: 30,
} as const;

export const DARK_THEME: Theme = {
  id: "falq-dark",
  appearance: "dark",
  screen: "#0B0D12",
  surface: "#141821",
  surfaceElevated: "#1C2230",
  glassFallback: "rgba(28, 34, 48, 0.82)",
  border: "rgba(255, 255, 255, 0.12)",
  foreground: "#F3F5F8",
  muted: "#94A0B8",
  primary: "#5B8CFF",
  primaryForeground: "#FFFFFF",
  primaryText: "#8BB0FF",
  secondaryButton: "#232A3B",
  secondaryButtonForeground: "#F3F5F8",
  subtleStrong: "rgba(255, 255, 255, 0.08)",
  accent: "#38D9A9",
  success: "#5EE9B5",
  warning: "#FFB86A",
  danger: "#FF637E",
  dangerBackground: "rgba(255, 99, 126, 0.16)",
  spacing: SHARED_SPACING,
  radii: SHARED_RADII,
  typography: SHARED_TYPOGRAPHY,
  safeArea: DEFAULT_SAFE_AREA_INSETS,
};

export const LIGHT_THEME: Theme = {
  id: "falq-light",
  appearance: "light",
  screen: "#F7F8FA",
  surface: "#FFFFFF",
  surfaceElevated: "#FFFFFF",
  glassFallback: "rgba(255, 255, 255, 0.86)",
  border: "rgba(15, 23, 42, 0.12)",
  foreground: "#0F172A",
  muted: "#64748B",
  primary: "#2563EB",
  primaryForeground: "#FFFFFF",
  primaryText: "#1D4ED8",
  secondaryButton: "#E2E8F0",
  secondaryButtonForeground: "#0F172A",
  subtleStrong: "rgba(15, 23, 42, 0.06)",
  accent: "#0D9488",
  success: "#007A55",
  warning: "#BB4D00",
  danger: "#DC2626",
  dangerBackground: "rgba(220, 38, 38, 0.12)",
  spacing: SHARED_SPACING,
  radii: SHARED_RADII,
  typography: SHARED_TYPOGRAPHY,
  safeArea: DEFAULT_SAFE_AREA_INSETS,
};

const ThemeContext = createContext<Theme>(DARK_THEME);

export function createTheme(appearance: ThemeAppearance, overrides?: Partial<Theme>): Theme {
  const base = appearance === "light" ? LIGHT_THEME : DARK_THEME;
  if (!overrides) return base;
  return {
    ...base,
    ...overrides,
    safeArea: overrides.safeArea ?? base.safeArea,
    spacing: overrides.spacing ?? base.spacing,
    radii: overrides.radii ?? base.radii,
    typography: overrides.typography ?? base.typography,
  };
}

export function ThemeProvider(props: {
  readonly theme?: Theme;
  readonly appearance?: ThemeAppearance;
  readonly safeArea?: SafeAreaInsets;
  readonly children?: ReactNode;
}): ReactElement {
  const base = props.theme ?? (props.appearance === "light" ? LIGHT_THEME : DARK_THEME);
  const resolved: Theme = props.safeArea ? { ...base, safeArea: props.safeArea } : base;
  return <ThemeContext.Provider value={resolved}>{props.children}</ThemeContext.Provider>;
}

export function useTheme(): Theme {
  return useContext(ThemeContext);
}

export function useSafeAreaInsets(): SafeAreaInsets {
  return useContext(ThemeContext).safeArea;
}

export function definePlugin(setup: MobilePluginSetup): MobilePluginDefinition {
  return { kind: "falq-mobile-plugin", setup };
}

// ---- Layout & CSS Translation ----

interface ResolvedPadding {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

interface SerializedLayoutMeta {
  readonly flexDirection: "row" | "column";
  readonly flex?: number;
  readonly gap: number;
  readonly width?: Dimension;
  readonly height?: Dimension;
  readonly minWidth?: number;
  readonly minHeight?: number;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly padding: ResolvedPadding;
  readonly margin: ResolvedPadding;
  readonly horizontalScroll?: boolean;
  readonly intrinsicWidth?: number;
  readonly intrinsicHeight?: number;
}

function resolveEdges(
  all?: number,
  horizontal?: number,
  vertical?: number,
  top?: number,
  right?: number,
  bottom?: number,
  left?: number,
): ResolvedPadding {
  const base = all ?? 0;
  return {
    top: top ?? vertical ?? base,
    right: right ?? horizontal ?? base,
    bottom: bottom ?? vertical ?? base,
    left: left ?? horizontal ?? base,
  };
}

function dimToCss(dim: Dimension | undefined): number | string | undefined {
  if (dim === undefined) return undefined;
  return typeof dim === "number" ? `${dim}px` : dim;
}

function layoutToCss(layout?: LayoutStyle, surface?: SurfaceStyle): CSSProperties {
  const pad = resolveEdges(
    layout?.padding,
    layout?.paddingHorizontal,
    layout?.paddingVertical,
    layout?.paddingTop,
    layout?.paddingRight,
    layout?.paddingBottom,
    layout?.paddingLeft,
  );
  const mar = resolveEdges(
    layout?.margin,
    layout?.marginHorizontal,
    layout?.marginVertical,
    layout?.marginTop,
    layout?.marginRight,
    layout?.marginBottom,
    layout?.marginLeft,
  );
  const css: CSSProperties = {
    boxSizing: "border-box",
    display: "flex",
    flexDirection: layout?.flexDirection ?? "column",
    paddingTop: pad.top || undefined,
    paddingRight: pad.right || undefined,
    paddingBottom: pad.bottom || undefined,
    paddingLeft: pad.left || undefined,
    marginTop: mar.top || undefined,
    marginRight: mar.right || undefined,
    marginBottom: mar.bottom || undefined,
    marginLeft: mar.left || undefined,
    flex: layout?.flex,
    flexGrow: layout?.flexGrow,
    flexShrink: layout?.flexShrink,
    flexWrap: layout?.flexWrap,
    alignItems: layout?.alignItems,
    alignSelf: layout?.alignSelf,
    justifyContent: layout?.justifyContent,
    gap: layout?.gap,
    rowGap: layout?.rowGap,
    columnGap: layout?.columnGap,
    width: dimToCss(layout?.width),
    height: dimToCss(layout?.height),
    minWidth: layout?.minWidth,
    minHeight: layout?.minHeight,
    maxWidth: layout?.maxWidth,
    maxHeight: layout?.maxHeight,
    overflow: layout?.overflow,
    position: layout?.position,
    top: layout?.top,
    bottom: layout?.bottom,
    left: layout?.left,
    right: layout?.right,
    borderWidth: layout?.borderWidth,
    borderStyle: layout?.borderWidth ? "solid" : undefined,
    backgroundColor: surface?.background,
    borderColor: surface?.borderColor,
    borderRadius: surface?.cornerRadius,
    opacity: surface?.opacity,
    backdropFilter: surface?.blurRadius ? `blur(${surface.blurRadius}px)` : undefined,
  };
  return css;
}

function serializeLayoutMeta(
  layout?: LayoutStyle,
  extra?: {
    readonly horizontalScroll?: boolean;
    readonly intrinsicWidth?: number;
    readonly intrinsicHeight?: number;
  },
): string {
  const dir = layout?.flexDirection === "row" || layout?.flexDirection === "row-reverse" ? "row" : "column";
  const meta: SerializedLayoutMeta = {
    flexDirection: dir,
    ...(layout?.flex !== undefined ? { flex: layout.flex } : {}),
    gap: layout?.gap ?? (dir === "row" ? layout?.columnGap : layout?.rowGap) ?? 0,
    ...(layout?.width !== undefined ? { width: layout.width } : {}),
    ...(layout?.height !== undefined ? { height: layout.height } : {}),
    ...(layout?.minWidth !== undefined ? { minWidth: layout.minWidth } : {}),
    ...(layout?.minHeight !== undefined ? { minHeight: layout.minHeight } : {}),
    ...(layout?.maxWidth !== undefined ? { maxWidth: layout.maxWidth } : {}),
    ...(layout?.maxHeight !== undefined ? { maxHeight: layout.maxHeight } : {}),
    padding: resolveEdges(
      layout?.padding,
      layout?.paddingHorizontal,
      layout?.paddingVertical,
      layout?.paddingTop,
      layout?.paddingRight,
      layout?.paddingBottom,
      layout?.paddingLeft,
    ),
    margin: resolveEdges(
      layout?.margin,
      layout?.marginHorizontal,
      layout?.marginVertical,
      layout?.marginTop,
      layout?.marginRight,
      layout?.marginBottom,
      layout?.marginLeft,
    ),
    ...(extra?.horizontalScroll ? { horizontalScroll: true } : {}),
    ...(extra?.intrinsicWidth !== undefined ? { intrinsicWidth: extra.intrinsicWidth } : {}),
    ...(extra?.intrinsicHeight !== undefined ? { intrinsicHeight: extra.intrinsicHeight } : {}),
  };
  return JSON.stringify(meta);
}

// ---- Phone Frame & NitroUI Primitives ----

export interface PhoneFrameProps {
  readonly width?: number;
  readonly height?: number;
  readonly appearance?: ThemeAppearance;
  readonly theme?: Theme;
  readonly safeArea?: SafeAreaInsets;
  readonly children?: ReactNode;
}

export function PhoneFrame(props: PhoneFrameProps): ReactElement {
  const inherited = useTheme();
  const base = props.theme ?? (props.appearance ? createTheme(props.appearance) : inherited);
  const safeArea = props.safeArea ?? base.safeArea;
  const resolvedTheme: Theme = { ...base, safeArea };
  const width = props.width ?? MOBILE_FRAME_WIDTH;
  const height = props.height ?? MOBILE_FRAME_HEIGHT;

  const frameLayout: LayoutStyle = {
    width,
    height,
    flexDirection: "column",
    paddingTop: safeArea.top,
    paddingBottom: safeArea.bottom,
    paddingLeft: safeArea.left,
    paddingRight: safeArea.right,
    overflow: "hidden",
  };

  return (
    <ThemeContext.Provider value={resolvedTheme}>
      <div
        data-nitro-type="PhoneFrame"
        data-nitro-id="phone-frame"
        data-nitro-appearance={resolvedTheme.appearance}
        data-nitro-layout={serializeLayoutMeta(frameLayout)}
        style={{
          ...layoutToCss(frameLayout, { background: resolvedTheme.screen }),
          color: resolvedTheme.foreground,
          fontFamily: resolvedTheme.typography.fontFamily,
          position: "relative",
        }}
      >
        {props.children}
      </div>
    </ThemeContext.Provider>
  );
}

export function View(props: ViewProps): ReactElement {
  const isInteractive = props.interactive === true || typeof props.onPress === "function";
  const css = layoutToCss(props.layout, props.style);
  return (
    <div
      data-nitro-type="View"
      data-nitro-id={props.testID ?? props.accessibilityLabel ?? ""}
      data-nitro-interactive={isInteractive ? "true" : undefined}
      data-nitro-layout={serializeLayoutMeta(props.layout)}
      role={isInteractive ? "button" : undefined}
      onClick={props.onPress}
      style={{
        ...css,
        cursor: isInteractive ? "pointer" : undefined,
      }}
    >
      {props.children}
    </div>
  );
}

export function Label(props: LabelProps): ReactElement {
  const theme = useTheme();
  const fontSize = props.fontSize ?? theme.typography.body;
  const textContent = typeof props.children === "string" || typeof props.children === "number"
    ? String(props.children)
    : "";
  const estimatedWidth = Math.ceil(textContent.length * fontSize * 0.54);
  const estimatedHeight = Math.ceil(fontSize * 1.35);
  const weightMap: Record<string, number> = {
    regular: 400,
    medium: 500,
    semibold: 600,
    bold: 700,
  };
  const fontWeight = props.fontWeight
    ? (weightMap[props.fontWeight] ?? Number(props.fontWeight))
    : 400;

  return (
    <span
      data-nitro-type="Label"
      data-nitro-id={props.testID ?? props.accessibilityLabel ?? ""}
      data-nitro-layout={serializeLayoutMeta(props.layout, {
        intrinsicWidth: estimatedWidth,
        intrinsicHeight: estimatedHeight,
      })}
      style={{
        ...layoutToCss(props.layout, props.style),
        display: "inline-flex",
        fontSize,
        fontWeight,
        color: props.color ?? theme.foreground,
        textAlign: props.textAlign,
        fontFamily: props.monospace ? theme.typography.monoFamily : theme.typography.fontFamily,
        lineHeight: 1.35,
      }}
    >
      {props.children}
    </span>
  );
}

export function ScrollView(props: ScrollViewProps): ReactElement {
  const horizontal = props.horizontal === true;
  const mergedLayout: LayoutStyle = {
    ...props.layout,
    flexDirection: horizontal ? "row" : (props.layout?.flexDirection ?? "column"),
    overflow: "scroll",
  };
  return (
    <div
      data-nitro-type="ScrollView"
      data-nitro-id={props.testID ?? props.accessibilityLabel ?? ""}
      data-nitro-layout={serializeLayoutMeta(mergedLayout, { horizontalScroll: horizontal })}
      style={{
        ...layoutToCss(mergedLayout, props.style),
        overflowX: horizontal ? "auto" : "hidden",
        overflowY: horizontal ? "hidden" : "auto",
      }}
    >
      {props.children}
    </div>
  );
}

export function ImageView(props: ImageViewProps): ReactElement {
  const width = props.width ?? (typeof props.layout?.width === "number" ? props.layout.width : 120);
  const height = props.height ?? (typeof props.layout?.height === "number" ? props.layout.height : 120);
  const mergedLayout: LayoutStyle = {
    ...props.layout,
    width: props.layout?.width ?? width,
    height: props.layout?.height ?? height,
  };
  return (
    <img
      src={props.source}
      alt={props.alt ?? ""}
      data-nitro-type="ImageView"
      data-nitro-id={props.testID ?? props.accessibilityLabel ?? props.alt ?? ""}
      data-nitro-layout={serializeLayoutMeta(mergedLayout, {
        intrinsicWidth: width,
        intrinsicHeight: height,
      })}
      style={{
        ...layoutToCss(mergedLayout, props.style),
        objectFit: props.contentFit ?? "cover",
        display: "block",
      }}
    />
  );
}

export function GlassView(props: GlassViewProps): ReactElement {
  const theme = useTheme();
  const isInteractive = props.interactive === true || typeof props.onPress === "function";
  const mergedLayout: LayoutStyle = {
    borderWidth: 1,
    ...props.layout,
  };
  const mergedStyle: SurfaceStyle = {
    background: theme.glassFallback,
    borderColor: theme.border,
    cornerRadius: props.cornerRadius ?? theme.radii.lg,
    blurRadius: props.intensity ?? 18,
    ...props.style,
  };
  return (
    <div
      data-nitro-type="GlassView"
      data-nitro-id={props.testID ?? props.accessibilityLabel ?? ""}
      data-nitro-interactive={isInteractive ? "true" : undefined}
      data-nitro-layout={serializeLayoutMeta(mergedLayout)}
      role={isInteractive ? "button" : undefined}
      onClick={props.onPress}
      style={{
        ...layoutToCss(mergedLayout, mergedStyle),
        cursor: isInteractive ? "pointer" : undefined,
      }}
    >
      {props.children}
    </div>
  );
}

function buttonToneColors(theme: Theme, tone: ButtonTone): { readonly background: string | undefined; readonly foreground: string } {
  switch (tone) {
    case "primary":
      return { background: theme.primary, foreground: theme.primaryForeground };
    case "secondary":
      return { background: theme.secondaryButton, foreground: theme.secondaryButtonForeground };
    case "danger":
      return { background: theme.dangerBackground, foreground: theme.danger };
    case "text":
      return { background: undefined, foreground: theme.primaryText };
    case "contrast":
      return { background: theme.foreground, foreground: theme.screen };
  }
}

export function Button(props: ButtonProps): ReactElement {
  const theme = useTheme();
  const disabled = props.disabled === true;
  const colors = buttonToneColors(theme, props.tone ?? "secondary");
  const background = disabled ? theme.subtleStrong : colors.background;
  const foreground = disabled ? theme.muted : colors.foreground;

  const defaultMinHeight = props.compact ? 40 : MIN_TOUCH_TARGET_DP;
  const defaultMinWidth = MIN_TOUCH_TARGET_DP;
  const padH = props.compact ? 16 : 20;
  const intrinsicWidth = Math.max(
    defaultMinWidth,
    Math.ceil(props.label.length * 8.5) + padH * 2,
  );

  const mergedLayout: LayoutStyle = {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    ...(props.layout?.height === undefined ? { minHeight: defaultMinHeight } : {}),
    ...(props.layout?.width === undefined ? { minWidth: defaultMinWidth } : {}),
    paddingLeft: padH,
    paddingRight: padH,
    alignSelf: props.fullWidth ? "stretch" : "flex-start",
    ...props.layout,
  };
  const mergedStyle: SurfaceStyle = {
    ...(background !== undefined ? { background } : {}),
    cornerRadius: 22,
    ...(disabled ? { opacity: 0.5 } : {}),
    ...props.style,
  };

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={props.onPress}
      data-nitro-type="Button"
      data-nitro-id={props.testID ?? props.accessibilityLabel ?? props.label}
      data-nitro-interactive="true"
      data-nitro-layout={serializeLayoutMeta(mergedLayout, {
        intrinsicWidth,
        intrinsicHeight: defaultMinHeight,
      })}
      style={{
        ...layoutToCss(mergedLayout, mergedStyle),
        border: mergedLayout.borderWidth ? undefined : "none",
        color: foreground,
        fontSize: 16,
        fontWeight: 500,
        fontFamily: theme.typography.fontFamily,
        cursor: disabled ? "not-allowed" : "pointer",
      }}
    >
      {props.label}
    </button>
  );
}

export function TextField(props: TextFieldProps): ReactElement {
  const theme = useTheme();
  const mergedLayout: LayoutStyle = {
    ...(props.layout?.height === undefined ? { minHeight: MIN_TOUCH_TARGET_DP } : {}),
    ...(props.layout?.width === undefined ? { minWidth: MIN_TOUCH_TARGET_DP } : {}),
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderWidth: 1,
    width: props.layout?.width ?? "100%",
    ...props.layout,
  };
  const mergedStyle: SurfaceStyle = {
    background: theme.surface,
    borderColor: theme.border,
    cornerRadius: theme.radii.md,
    ...props.style,
  };

  const commonStyle: CSSProperties = {
    ...layoutToCss(mergedLayout, mergedStyle),
    color: theme.foreground,
    fontSize: theme.typography.body,
    fontFamily: theme.typography.fontFamily,
    outline: "none",
  };

  if (props.multiline) {
    return (
      <textarea
        value={props.value}
        placeholder={props.placeholder}
        disabled={props.disabled}
        onChange={(e) => props.onChangeText(e.target.value)}
        data-nitro-type="TextField"
        data-nitro-id={props.testID ?? props.accessibilityLabel ?? props.placeholder ?? "TextField"}
        data-nitro-interactive="true"
        data-nitro-layout={serializeLayoutMeta(mergedLayout, {
          intrinsicWidth: 240,
          intrinsicHeight: 88,
        })}
        style={commonStyle}
      />
    );
  }

  return (
    <input
      type={props.secureTextEntry ? "password" : "text"}
      value={props.value}
      placeholder={props.placeholder}
      disabled={props.disabled}
      onChange={(e) => props.onChangeText(e.target.value)}
      data-nitro-type="TextField"
      data-nitro-id={props.testID ?? props.accessibilityLabel ?? props.placeholder ?? "TextField"}
      data-nitro-interactive="true"
      data-nitro-layout={serializeLayoutMeta(mergedLayout, {
        intrinsicWidth: 240,
        intrinsicHeight: MIN_TOUCH_TARGET_DP,
      })}
      style={commonStyle}
    />
  );
}

export function ModalSheet(props: ModalSheetProps): ReactElement | null {
  const theme = useTheme();
  if (!props.visible) return null;

  const sheetLayout: LayoutStyle = {
    width: "100%",
    padding: 16,
    gap: 12,
    borderWidth: 1,
    ...props.layout,
  };

  return (
    <div
      data-nitro-type="ModalSheet"
      data-nitro-id={props.testID ?? props.title ?? "ModalSheet"}
      data-nitro-layout={serializeLayoutMeta(sheetLayout)}
      style={{
        ...layoutToCss(sheetLayout, {
          background: theme.surfaceElevated,
          borderColor: theme.border,
          cornerRadius: theme.radii.lg,
          ...props.style,
        }),
      }}
    >
      {props.title ? (
        <Label fontSize={theme.typography.subhead} fontWeight="semibold">
          {props.title}
        </Label>
      ) : null}
      {props.children}
    </div>
  );
}

// ---- Zero-Emulator 390x844 Layout Verifier ----

export interface AuditRuntimeError {
  readonly message: string;
  readonly stack?: string;
}

export interface LayoutOverflowFinding {
  readonly id: string;
  readonly type: string;
  readonly rightEdge: number;
  readonly viewportWidth: number;
  readonly overflowPx: number;
}

export interface ZeroSizeInteractiveFinding {
  readonly id: string;
  readonly type: string;
  readonly width: number;
  readonly height: number;
}

export interface SmallTouchTargetFinding {
  readonly id: string;
  readonly type: string;
  readonly width: number;
  readonly height: number;
  readonly minRequired: number;
}

export interface MobileLayoutAuditOptions {
  readonly width?: number;
  readonly height?: number;
  readonly appearance?: ThemeAppearance;
  readonly theme?: Theme;
  readonly safeArea?: SafeAreaInsets;
  readonly minTouchTarget?: number;
}

export interface MobileLayoutAuditReport {
  readonly viewport: { readonly width: number; readonly height: number };
  readonly passed: boolean;
  readonly runtimeErrors: readonly AuditRuntimeError[];
  readonly overflows: readonly LayoutOverflowFinding[];
  readonly zeroSizeInteractive: readonly ZeroSizeInteractiveFinding[];
  readonly smallTouchTargets: readonly SmallTouchTargetFinding[];
}

interface ParsedNode {
  readonly tag: string;
  readonly nitroType: string;
  readonly id: string;
  readonly interactive: boolean;
  readonly meta: SerializedLayoutMeta | null;
  readonly children: ParsedNode[];
}

const VOID_TAGS = new Set(["img", "input", "br", "hr", "meta", "link"]);

function decodeHtmlAttr(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
  let match: RegExpExecArray | null = attrRegex.exec(attrSource);
  while (match !== null) {
    const key = match[1];
    if (key) {
      attrs[key] = match[2] !== undefined ? decodeHtmlAttr(match[2]) : "";
    }
    match = attrRegex.exec(attrSource);
  }
  return attrs;
}

function parseRenderedMarkup(html: string): ParsedNode[] {
  const roots: ParsedNode[] = [];
  const stack: ParsedNode[] = [];
  const tagRegex = /<\/?([a-zA-Z0-9]+)([^>]*?)(\/?)>/g;

  let match: RegExpExecArray | null = tagRegex.exec(html);
  while (match !== null) {
    const full = match[0];
    const tag = (match[1] ?? "").toLowerCase();
    const attrSource = match[2] ?? "";
    const selfClosing = match[3] === "/" || VOID_TAGS.has(tag);

    if (full.startsWith("</")) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i]?.tag === tag) {
          stack.length = i;
          break;
        }
      }
    } else {
      const attrs = parseAttributes(attrSource);
      let meta: SerializedLayoutMeta | null = null;
      const rawLayout = attrs["data-nitro-layout"];
      if (rawLayout) {
        try {
          meta = JSON.parse(rawLayout) as SerializedLayoutMeta;
        } catch {
          meta = null;
        }
      }
      const node: ParsedNode = {
        tag,
        nitroType: attrs["data-nitro-type"] ?? tag,
        id: attrs["data-nitro-id"] ?? "",
        interactive: attrs["data-nitro-interactive"] === "true",
        meta,
        children: [],
      };
      const parent = stack[stack.length - 1];
      if (parent) {
        parent.children.push(node);
      } else {
        roots.push(node);
      }
      if (!selfClosing) {
        stack.push(node);
      }
    }

    match = tagRegex.exec(html);
  }

  return roots;
}

function resolveDimension(
  dim: Dimension | undefined,
  parentAvailable: number,
): number | undefined {
  if (dim === undefined || dim === "auto") return undefined;
  if (typeof dim === "number") return dim;
  if (dim.endsWith("%")) {
    const pct = Number.parseFloat(dim.slice(0, -1));
    if (Number.isFinite(pct)) {
      return (parentAvailable * pct) / 100;
    }
  }
  return undefined;
}

interface ComputedBox {
  readonly node: ParsedNode;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly clippedHorizontally: boolean;
}

function measureNode(
  node: ParsedNode,
  originX: number,
  originY: number,
  availWidth: number,
  availHeight: number,
  inHorizontalScroll: boolean,
  boxes: ComputedBox[],
): { readonly width: number; readonly height: number } {
  const meta = node.meta;
  const pad = meta?.padding ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const mar = meta?.margin ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const dir = meta?.flexDirection ?? "column";
  const gap = meta?.gap ?? 0;

  const explicitW = resolveDimension(meta?.width, Math.max(0, availWidth - mar.left - mar.right));
  const explicitH = resolveDimension(meta?.height, Math.max(0, availHeight - mar.top - mar.bottom));

  const x = originX + mar.left;
  const y = originY + mar.top;

  const maxInnerW = Math.max(
    0,
    (explicitW ?? Math.max(0, availWidth - mar.left - mar.right)) - pad.left - pad.right,
  );
  const maxInnerH = Math.max(
    0,
    (explicitH ?? Math.max(0, availHeight - mar.top - mar.bottom)) - pad.top - pad.bottom,
  );

  const childHorizontalScroll = inHorizontalScroll || meta?.horizontalScroll === true;

  let contentW = 0;
  let contentH = 0;

  if (node.children.length > 0) {
    if (dir === "row") {
      let cursorX = x + pad.left;
      const startY = y + pad.top;
      let maxChildH = 0;
      const flexChildren = node.children.filter((c) => (c.meta?.flex ?? 0) > 0);
      const totalFlex = flexChildren.reduce((sum, c) => sum + (c.meta?.flex ?? 0), 0);
      const totalGap = gap * Math.max(0, node.children.length - 1);

      // Estimate fixed width first if there are flex children in a row.
      let fixedUsed = totalGap;
      if (totalFlex > 0) {
        for (const child of node.children) {
          if ((child.meta?.flex ?? 0) > 0) continue;
          const cw = resolveDimension(child.meta?.width, maxInnerW) ?? child.meta?.intrinsicWidth ?? child.meta?.minWidth ?? 0;
          fixedUsed += cw + (child.meta?.margin.left ?? 0) + (child.meta?.margin.right ?? 0);
        }
      }
      const remainingFlexW = Math.max(0, maxInnerW - fixedUsed);

      for (let i = 0; i < node.children.length; i += 1) {
        const child = node.children[i];
        if (!child) continue;
        const childFlex = child.meta?.flex ?? 0;
        const childAvailW = childFlex > 0 && totalFlex > 0
          ? (remainingFlexW * childFlex) / totalFlex
          : maxInnerW;
        const measured = measureNode(
          child,
          cursorX,
          startY,
          childAvailW,
          maxInnerH,
          childHorizontalScroll,
          boxes,
        );
        const childMar = child.meta?.margin ?? { top: 0, right: 0, bottom: 0, left: 0 };
        const spanW = measured.width + childMar.left + childMar.right;
        const spanH = measured.height + childMar.top + childMar.bottom;
        cursorX += spanW + (i < node.children.length - 1 ? gap : 0);
        contentW += spanW + (i < node.children.length - 1 ? gap : 0);
        if (spanH > maxChildH) maxChildH = spanH;
      }
      contentH = maxChildH;
    } else {
      const startX = x + pad.left;
      let cursorY = y + pad.top;
      let maxChildW = 0;
      for (let i = 0; i < node.children.length; i += 1) {
        const child = node.children[i];
        if (!child) continue;
        const measured = measureNode(
          child,
          startX,
          cursorY,
          maxInnerW,
          maxInnerH,
          childHorizontalScroll,
          boxes,
        );
        const childMar = child.meta?.margin ?? { top: 0, right: 0, bottom: 0, left: 0 };
        const spanW = measured.width + childMar.left + childMar.right;
        const spanH = measured.height + childMar.top + childMar.bottom;
        cursorY += spanH + (i < node.children.length - 1 ? gap : 0);
        contentH += spanH + (i < node.children.length - 1 ? gap : 0);
        if (spanW > maxChildW) maxChildW = spanW;
      }
      contentW = maxChildW;
    }
  }

  let width: number;
  if (explicitW !== undefined) {
    width = explicitW;
  } else if (meta?.horizontalScroll === true) {
    width = Math.max(0, availWidth - mar.left - mar.right);
  } else if (meta?.intrinsicWidth !== undefined) {
    width = Math.min(maxInnerW + pad.left + pad.right, meta.intrinsicWidth);
  } else if (node.nitroType === "View" || node.nitroType === "GlassView" || node.nitroType === "ScrollView" || node.nitroType === "ModalSheet") {
    width = Math.max(contentW + pad.left + pad.right, Math.max(0, availWidth - mar.left - mar.right));
  } else {
    width = contentW + pad.left + pad.right;
  }

  let height: number;
  if (explicitH !== undefined) {
    height = explicitH;
  } else if (meta?.intrinsicHeight !== undefined) {
    height = meta.intrinsicHeight;
  } else {
    height = contentH + pad.top + pad.bottom;
  }

  if (meta?.minWidth !== undefined && width < meta.minWidth) width = meta.minWidth;
  if (meta?.maxWidth !== undefined && width > meta.maxWidth) width = meta.maxWidth;
  if (meta?.minHeight !== undefined && height < meta.minHeight) height = meta.minHeight;
  if (meta?.maxHeight !== undefined && height > meta.maxHeight) height = meta.maxHeight;

  boxes.push({
    node,
    x,
    y,
    width,
    height,
    clippedHorizontally: inHorizontalScroll,
  });

  return { width, height };
}

export function auditMobileLayout(
  tree: ReactElement,
  options?: MobileLayoutAuditOptions,
): MobileLayoutAuditReport {
  const viewportWidth = options?.width ?? MOBILE_FRAME_WIDTH;
  const viewportHeight = options?.height ?? MOBILE_FRAME_HEIGHT;
  const minTouchTarget = options?.minTouchTarget ?? MIN_TOUCH_TARGET_DP;

  const runtimeErrors: AuditRuntimeError[] = [];
  const overflows: LayoutOverflowFinding[] = [];
  const zeroSizeInteractive: ZeroSizeInteractiveFinding[] = [];
  const smallTouchTargets: SmallTouchTargetFinding[] = [];

  let markup = "";
  try {
    markup = renderToStaticMarkup(
      <PhoneFrame
        width={viewportWidth}
        height={viewportHeight}
        {...(options?.appearance ? { appearance: options.appearance } : {})}
        {...(options?.theme ? { theme: options.theme } : {})}
        {...(options?.safeArea ? { safeArea: options.safeArea } : {})}
      >
        {tree}
      </PhoneFrame>,
    );
  } catch (err: unknown) {
    if (err instanceof Error) {
      runtimeErrors.push({
        message: err.message,
        ...(err.stack ? { stack: err.stack } : {}),
      });
    } else {
      runtimeErrors.push({ message: String(err) });
    }
    return {
      viewport: { width: viewportWidth, height: viewportHeight },
      passed: false,
      runtimeErrors,
      overflows,
      zeroSizeInteractive,
      smallTouchTargets,
    };
  }

  const roots = parseRenderedMarkup(markup);
  const boxes: ComputedBox[] = [];
  for (const root of roots) {
    measureNode(root, 0, 0, viewportWidth, viewportHeight, false, boxes);
  }

  for (const box of boxes) {
    if (box.node.nitroType === "PhoneFrame") continue;
    const label = box.node.id || box.node.nitroType;
    const rightEdge = box.x + box.width;

    if (!box.clippedHorizontally && rightEdge > viewportWidth + 0.5) {
      overflows.push({
        id: label,
        type: box.node.nitroType,
        rightEdge: Math.round(rightEdge * 100) / 100,
        viewportWidth,
        overflowPx: Math.round((rightEdge - viewportWidth) * 100) / 100,
      });
    }

    if (box.node.interactive) {
      if (box.width <= 0 || box.height <= 0) {
        zeroSizeInteractive.push({
          id: label,
          type: box.node.nitroType,
          width: box.width,
          height: box.height,
        });
      } else if (box.width < minTouchTarget || box.height < minTouchTarget) {
        smallTouchTargets.push({
          id: label,
          type: box.node.nitroType,
          width: Math.round(box.width * 100) / 100,
          height: Math.round(box.height * 100) / 100,
          minRequired: minTouchTarget,
        });
      }
    }
  }

  const passed =
    runtimeErrors.length === 0 &&
    overflows.length === 0 &&
    zeroSizeInteractive.length === 0 &&
    smallTouchTargets.length === 0;

  return {
    viewport: { width: viewportWidth, height: viewportHeight },
    passed,
    runtimeErrors,
    overflows,
    zeroSizeInteractive,
    smallTouchTargets,
  };
}
