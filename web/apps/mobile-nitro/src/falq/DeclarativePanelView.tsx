import {
  type DeclarativeComponentKind,
  type DeclarativeNode,
  type DeclarativePanelDocument,
  type DeclarativePanelThemeOverrides,
  type DeclarativeSelectOption,
  type DeclarativeStyle,
  type DeclarativeTabItem,
  type DeclarativeTableColumn,
  type DeclarativeThemePalette,
  resolveSemanticToken,
  validateDeclarativePanel,
} from "@falq/client-runtime/plugins";
import { useCallback, useMemo, useState } from "react";
import { ScrollView, Text, TextInput, View } from "nitro-ui-renderer";

import { platformFetch } from "../platform/globals.ts";
import { Pressable } from "../ui/Pressable.tsx";
import { type Theme, useTheme } from "../ui/theme.ts";
import { type MobileServerConnection, mobileExtensionHost } from "./mobileExtensions.ts";

export interface DeclarativePanelActionResult {
  readonly ok: boolean;
  readonly panel?: DeclarativePanelDocument;
  readonly message?: string;
}

export interface DispatchDeclarativePanelActionParams {
  readonly connection: MobileServerConnection;
  readonly extId: string;
  readonly action: string;
  readonly payload?: Record<string, unknown>;
  readonly formValues?: Readonly<Record<string, string | boolean>>;
}

export interface DeclarativePanelViewProps {
  readonly document: DeclarativePanelDocument;
  readonly extId?: string;
  readonly connection?: MobileServerConnection | null;
  readonly onAction?:
    | ((
        action: string,
        payload: Record<string, unknown>,
      ) => void | Promise<DeclarativePanelActionResult | void>)
    | undefined;
  readonly disabled?: boolean;
}

type FormState = Readonly<Record<string, string | boolean>>;

const MAX_RENDER_DEPTH = 16;
const MAX_RENDER_NODES = 512;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Checks whether an unknown object looks like a `DeclarativePanelDocument`
 * (contains `body`, `children`, `type`, or `kind`, and is not a Lua `nodes` tree).
 */
export function isDeclarativePanelDocument(value: unknown): value is DeclarativePanelDocument {
  if (!isRecord(value)) return false;
  if (Array.isArray(value.nodes)) return false;
  return (
    isRecord(value.body) ||
    Array.isArray(value.children) ||
    typeof value.type === "string" ||
    typeof value.kind === "string"
  );
}

/**
 * Maps the active Android/iOS NitroUI `Theme` into a cross-platform `DeclarativeThemePalette`,
 * honoring optional panel-root `theme` overrides (`surface`, `elevated`, `accent`, `text`,
 * `muted`, `border`).
 */
export interface DeclarativeThemeSource {
  readonly screen: string;
  readonly groupedCard: string;
  readonly card: string;
  readonly cardAlt: string;
  readonly foreground: string;
  readonly muted: string;
  readonly border: string;
  readonly primary: string;
  readonly primaryForeground: string;
  readonly online: string;
  readonly warningForeground: string;
  readonly danger: string;
  readonly appearance: "dark" | "light";
}

export function themeToDeclarativePalette(
  theme: DeclarativeThemeSource | Theme,
  overrides?: DeclarativePanelThemeOverrides,
): DeclarativeThemePalette {
  const isDark = theme.appearance === "dark";
  return {
    screen: theme.screen,
    surface: overrides?.surface?.trim() || theme.groupedCard || theme.card,
    elevated: overrides?.elevated?.trim() || theme.cardAlt || theme.card,
    text: overrides?.text?.trim() || theme.foreground,
    muted: overrides?.muted?.trim() || theme.muted,
    border: overrides?.border?.trim() || theme.border,
    accent: overrides?.accent?.trim() || theme.primary,
    accentFg: theme.primaryForeground,
    success: theme.online,
    warning: theme.warningForeground,
    danger: theme.danger,
    diffAdd: isDark ? "#133925" : "#dcfce7",
    diffDel: isDark ? "#431820" : "#fee2e2",
  };
}

function parseRadius(raw: number | string | undefined, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, raw);
  if (typeof raw === "string") {
    const num = Number.parseFloat(raw);
    if (Number.isFinite(num)) return Math.max(0, num);
  }
  return fallback;
}

function densityScale(density: DeclarativePanelThemeOverrides["density"]): number {
  switch (density) {
    case "compact":
      return 0.75;
    case "spacious":
      return 1.3;
    default:
      return 1;
  }
}

/**
 * Resolves a node's `DeclarativeStyle` `$token` references (`$screen`, `$surface`, `$elevated`,
 * `$accent`, `$muted`, `$border`, `$success`, `$warning`, `$danger`, etc.) against `palette`.
 */
export function resolveDeclarativeNodeStyle(
  nodeStyle: DeclarativeStyle | undefined,
  palette: DeclarativeThemePalette,
  defaultRadius = 12,
): {
  readonly bg?: string;
  readonly fg?: string;
  readonly border?: string;
  readonly radius: number;
  readonly padding?: number;
  readonly gap?: number;
  readonly flex?: number;
  readonly width?: number;
  readonly minWidth?: number;
  readonly maxWidth?: number;
  readonly minHeight?: number;
  readonly alignSelf?: DeclarativeStyle["alignSelf"];
} {
  if (!nodeStyle) {
    return { radius: defaultRadius };
  }
  const bg = resolveSemanticToken(nodeStyle.bg, palette);
  const fg = resolveSemanticToken(nodeStyle.fg, palette);
  const border = resolveSemanticToken(nodeStyle.border, palette);
  return {
    ...(bg ? { bg } : {}),
    ...(fg ? { fg } : {}),
    ...(border ? { border } : {}),
    radius: parseRadius(nodeStyle.radius, defaultRadius),
    ...(nodeStyle.padding !== undefined ? { padding: nodeStyle.padding } : {}),
    ...(nodeStyle.gap !== undefined ? { gap: nodeStyle.gap } : {}),
    ...(nodeStyle.flex !== undefined ? { flex: nodeStyle.flex } : {}),
    ...(nodeStyle.width !== undefined ? { width: nodeStyle.width } : {}),
    ...(nodeStyle.minWidth !== undefined ? { minWidth: nodeStyle.minWidth } : {}),
    ...(nodeStyle.maxWidth !== undefined ? { maxWidth: nodeStyle.maxWidth } : {}),
    ...(nodeStyle.minHeight !== undefined ? { minHeight: nodeStyle.minHeight } : {}),
    ...(nodeStyle.alignSelf !== undefined ? { alignSelf: nodeStyle.alignSelf } : {}),
  };
}

/** Walks a `DeclarativePanelDocument` and extracts initial values for `input`, `select`, and `toggle` fields. */
export function collectInitialFormValues(doc: DeclarativePanelDocument): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  const visit = (node: DeclarativeNode | undefined, depth: number) => {
    if (!node || depth > MAX_RENDER_DEPTH) return;
    const kind = String(node.type ?? node.kind ?? "").toLowerCase();
    const name = node.name?.trim();
    if (name) {
      if (kind === "toggle") {
        values[name] = Boolean(node.checked ?? node.value ?? false);
      } else if (kind === "input" || kind === "select") {
        values[name] =
          node.value !== undefined && node.value !== null
            ? String(node.value)
            : kind === "select" && Array.isArray(node.options) && node.options[0]
              ? node.options[0].value
              : "";
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child, depth + 1);
    }
    if (Array.isArray(node.fields)) {
      for (const field of node.fields) visit(field, depth + 1);
    }
    if (kind === "tabs" && Array.isArray(node.items)) {
      for (const item of node.items) {
        if (isRecord(item) && isRecord(item.content)) {
          visit(item.content as unknown as DeclarativeNode, depth + 1);
        }
      }
    }
    if (node.footer) visit(node.footer, depth + 1);
  };
  if (doc.body) visit(doc.body, 0);
  if (Array.isArray(doc.children)) {
    for (const child of doc.children) visit(child, 0);
  }
  return values;
}

/** Pure immutable updater for declarative form field state. */
export function applyDeclarativeFormField(
  state: FormState,
  name: string,
  value: string | boolean,
): Record<string, string | boolean> {
  return { ...state, [name]: value };
}

/**
 * Dispatches an interactive panel action to `POST /api/v1/extensions/{id}/panel/action`
 * and decodes an optional updated `DeclarativePanelDocument` returned by the extension.
 */
export async function dispatchDeclarativePanelAction(
  params: DispatchDeclarativePanelActionParams,
): Promise<DeclarativePanelActionResult> {
  const base = params.connection.httpBaseUrl.trim().replace(/\/+$/, "");
  const extId = params.extId.trim();
  if (!base || !extId) {
    return { ok: false, message: "Missing server URL or extension id" };
  }
  const fetcher = params.connection.fetchFn ?? platformFetch;
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const token = params.connection.bearerToken?.trim();
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  const res = await fetcher(
    `${base}/api/v1/extensions/${encodeURIComponent(extId)}/panel/action`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: params.action,
        payload: {
          ...(params.payload ?? {}),
          ...(params.formValues ? { values: params.formValues } : {}),
        },
      }),
    },
  );
  if (!res.ok) {
    return { ok: false, message: `Action failed (${res.status})` };
  }
  try {
    const text = await res.text();
    if (!text.trim()) return { ok: true };
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) {
      const candidate = parsed.panel ?? parsed.document ?? parsed;
      const panel = isDeclarativePanelDocument(candidate) ? candidate : undefined;
      const message = typeof parsed.message === "string" ? parsed.message : undefined;
      return {
        ok: true,
        ...(panel ? { panel } : {}),
        ...(message ? { message } : {}),
      };
    }
    return { ok: true };
  } catch {
    return { ok: true };
  }
}

function toneColors(
  tone: DeclarativeNode["tone"] | string | undefined,
  palette: DeclarativeThemePalette,
): { readonly bg: string; readonly fg: string; readonly border: string } {
  switch (tone) {
    case "accent":
    case "primary":
      return { bg: palette.accent, fg: palette.accentFg, border: palette.accent };
    case "success":
      return { bg: palette.diffAdd, fg: palette.success, border: palette.success };
    case "warning":
      return { bg: palette.elevated, fg: palette.warning, border: palette.warning };
    case "danger":
    case "destructive":
      return { bg: palette.diffDel, fg: palette.danger, border: palette.danger };
    default:
      return { bg: palette.elevated, fg: palette.text, border: palette.border };
  }
}

function mapAlign(
  align: DeclarativeNode["align"],
): "flex-start" | "center" | "flex-end" | "stretch" | undefined {
  switch (align) {
    case "start":
      return "flex-start";
    case "center":
      return "center";
    case "end":
      return "flex-end";
    case "stretch":
      return "stretch";
    default:
      return undefined;
  }
}

function mapJustify(
  justify: DeclarativeNode["justify"],
): "flex-start" | "center" | "flex-end" | "space-between" | undefined {
  switch (justify) {
    case "start":
      return "flex-start";
    case "center":
      return "center";
    case "end":
      return "flex-end";
    case "between":
      return "space-between";
    default:
      return undefined;
  }
}

interface RenderContext {
  readonly palette: DeclarativeThemePalette;
  readonly radius: number;
  readonly scale: number;
  readonly formValues: FormState;
  readonly setField: (name: string, value: string | boolean) => void;
  readonly fireAction: (action: string, payload?: Record<string, unknown>) => void;
  readonly disabled: boolean;
  readonly budget: { remaining: number };
}

function DeclarativeCardNode({
  node,
  depth,
  ctx,
}: {
  readonly node: DeclarativeNode;
  readonly depth: number;
  readonly ctx: RenderContext;
}) {
  const [collapsed, setCollapsed] = useState(Boolean(node.defaultCollapsed));
  const resolved = resolveDeclarativeNodeStyle(node.style, ctx.palette, ctx.radius);
  const pad = resolved.padding ?? Math.round(12 * ctx.scale);
  const gap = resolved.gap ?? Math.round(8 * ctx.scale);
  return (
    <View
      layout={{
        flexDirection: "column",
        gap,
        padding: pad,
        borderWidth: 1,
        ...(resolved.flex !== undefined ? { flex: resolved.flex } : {}),
        ...(resolved.minHeight !== undefined ? { minHeight: resolved.minHeight } : {}),
      }}
      style={{
        background: resolved.bg ?? ctx.palette.surface,
        borderColor: resolved.border ?? ctx.palette.border,
        cornerRadius: resolved.radius,
      }}
    >
      {node.title || node.subtitle || node.collapsible ? (
        <Pressable
          disabled={!node.collapsible}
          onPress={() => {
            if (node.collapsible) setCollapsed((c) => !c);
          }}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View layout={{ flex: 1, gap: 2 }}>
            {node.title ? (
              <Text fontSize={14} fontWeight="semibold" color={resolved.fg ?? ctx.palette.text}>
                {node.title}
              </Text>
            ) : null}
            {node.subtitle ? (
              <Text fontSize={12} color={ctx.palette.muted}>
                {node.subtitle}
              </Text>
            ) : null}
          </View>
          {node.collapsible ? (
            <Text fontSize={12} fontWeight="semibold" color={ctx.palette.muted}>
              {collapsed ? "▸" : "▾"}
            </Text>
          ) : null}
        </Pressable>
      ) : null}
      {!collapsed && Array.isArray(node.children) ? (
        <View layout={{ flexDirection: "column", gap }}>
          {node.children.map((child, idx) => (
            <DeclarativeNodeView
              key={child.id ?? `card-child-${idx}`}
              node={child}
              depth={depth + 1}
              ctx={ctx}
            />
          ))}
        </View>
      ) : null}
      {!collapsed && node.footer ? (
        <View layout={{ paddingTop: 6 }}>
          <DeclarativeNodeView node={node.footer} depth={depth + 1} ctx={ctx} />
        </View>
      ) : null}
    </View>
  );
}

function DeclarativeTabsNode({
  node,
  depth,
  ctx,
}: {
  readonly node: DeclarativeNode;
  readonly depth: number;
  readonly ctx: RenderContext;
}) {
  const tabs = useMemo(
    () =>
      (Array.isArray(node.items) ? node.items : []).filter(
        (item): item is DeclarativeTabItem =>
          isRecord(item) && typeof item.id === "string" && typeof item.label === "string",
      ),
    [node.items],
  );
  const [selectedId, setSelectedId] = useState<string>(
    () => node.activeTab ?? tabs[0]?.id ?? "",
  );
  const active = tabs.find((t) => t.id === selectedId) ?? tabs[0];

  return (
    <View layout={{ flexDirection: "column", gap: Math.round(10 * ctx.scale) }}>
      <ScrollView layout={{ flexDirection: "row" }}>
        <View layout={{ flexDirection: "row", gap: 6 }}>
          {tabs.map((tab) => {
            const isActive = tab.id === active?.id;
            return (
              <Pressable
                key={tab.id}
                onPress={() => setSelectedId(tab.id)}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  minHeight: 36,
                  borderWidth: 1,
                }}
                style={{
                  background: isActive ? ctx.palette.accent : ctx.palette.elevated,
                  borderColor: isActive ? ctx.palette.accent : ctx.palette.border,
                  cornerRadius: 999,
                }}
              >
                <Text
                  fontSize={12}
                  fontWeight={isActive ? "semibold" : "medium"}
                  color={isActive ? ctx.palette.accentFg : ctx.palette.text}
                >
                  {tab.label}
                </Text>
                {tab.badge ? (
                  <Text
                    fontSize={10}
                    fontWeight="semibold"
                    color={isActive ? ctx.palette.accentFg : ctx.palette.muted}
                  >
                    {tab.badge}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      </ScrollView>
      {active?.content ? (
        <DeclarativeNodeView node={active.content} depth={depth + 1} ctx={ctx} />
      ) : null}
    </View>
  );
}

function DeclarativeListNode({
  node,
  ctx,
}: {
  readonly node: DeclarativeNode;
  readonly ctx: RenderContext;
}) {
  const [filter, setFilter] = useState("");
  const rawItems = Array.isArray(node.items) ? node.items : [];
  const query = filter.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!query) return rawItems;
    return rawItems.filter((item) => {
      if (typeof item === "string") return item.toLowerCase().includes(query);
      if (isRecord(item)) {
        const hay = `${item.title ?? ""} ${item.label ?? ""} ${item.subtitle ?? ""} ${item.description ?? ""}`.toLowerCase();
        return hay.includes(query);
      }
      return false;
    });
  }, [rawItems, query]);

  return (
    <View layout={{ flexDirection: "column", gap: Math.round(8 * ctx.scale) }}>
      {node.searchable ? (
        <TextInput
          defaultValue={filter}
          placeholder={node.placeholder ?? "Filter items..."}
          onTextChanged={(e) => setFilter(e.text)}
          layout={{ height: 38, paddingHorizontal: 10, borderWidth: 1 }}
          style={{
            background: ctx.palette.elevated,
            borderColor: ctx.palette.border,
            cornerRadius: Math.min(ctx.radius, 10),
          }}
        />
      ) : null}
      {filtered.length === 0 ? (
        <Text fontSize={12} color={ctx.palette.muted}>
          {node.emptyText ?? "No items"}
        </Text>
      ) : (
        <View layout={{ flexDirection: "column", gap: 6 }}>
          {filtered.map((item, idx) => {
            if (typeof item === "string") {
              return (
                <View
                  key={`str-${idx}`}
                  layout={{ paddingHorizontal: 10, paddingVertical: 8, borderWidth: 1 }}
                  style={{
                    background: ctx.palette.surface,
                    borderColor: ctx.palette.border,
                    cornerRadius: Math.min(ctx.radius, 10),
                  }}
                >
                  <Text fontSize={13} color={ctx.palette.text}>
                    {item}
                  </Text>
                </View>
              );
            }
            const rec = isRecord(item) ? item : {};
            const title = String(rec.title ?? rec.label ?? rec.id ?? `Item ${idx + 1}`);
            const subtitle = typeof rec.subtitle === "string" ? rec.subtitle : typeof rec.description === "string" ? rec.description : undefined;
            const badge = typeof rec.badge === "string" ? rec.badge : undefined;
            const action = typeof rec.action === "string" ? rec.action : node.action;
            const payload = isRecord(rec.payload) ? rec.payload : { item: rec, index: idx };
            return (
              <Pressable
                key={typeof rec.id === "string" ? rec.id : `obj-${idx}`}
                disabled={ctx.disabled || !action}
                onPress={() => {
                  if (action) ctx.fireAction(action, payload);
                }}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  borderWidth: 1,
                }}
                style={{
                  background: ctx.palette.surface,
                  borderColor: ctx.palette.border,
                  cornerRadius: Math.min(ctx.radius, 10),
                }}
              >
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text fontSize={13} fontWeight="medium" color={ctx.palette.text}>
                    {title}
                  </Text>
                  {subtitle ? (
                    <Text fontSize={11} color={ctx.palette.muted}>
                      {subtitle}
                    </Text>
                  ) : null}
                </View>
                {badge ? (
                  <View
                    layout={{ paddingHorizontal: 8, paddingVertical: 2 }}
                    style={{ background: ctx.palette.elevated, cornerRadius: 999 }}
                  >
                    <Text fontSize={11} fontWeight="medium" color={ctx.palette.muted}>
                      {badge}
                    </Text>
                  </View>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      )}
    </View>
  );
}

function DeclarativeTableNode({
  node,
  ctx,
}: {
  readonly node: DeclarativeNode;
  readonly ctx: RenderContext;
}) {
  const columns: readonly DeclarativeTableColumn[] = useMemo(() => {
    if (Array.isArray(node.columns)) return node.columns;
    const first = Array.isArray(node.rows) ? node.rows[0] : undefined;
    if (isRecord(first)) {
      return Object.keys(first).map((key) => ({ key, label: key }));
    }
    return [];
  }, [node.columns, node.rows]);

  const [sortKey, setSortKey] = useState<string | null>(null);
  const [sortAsc, setSortAsc] = useState(true);

  const rows = useMemo(() => {
    const base = Array.isArray(node.rows) ? [...node.rows] : [];
    if (!sortKey) return base;
    base.sort((a, b) => {
      const av = String(a[sortKey] ?? "");
      const bv = String(b[sortKey] ?? "");
      return sortAsc ? av.localeCompare(bv) : bv.localeCompare(av);
    });
    return base;
  }, [node.rows, sortKey, sortAsc]);

  if (columns.length === 0 || rows.length === 0) {
    return (
      <Text fontSize={12} color={ctx.palette.muted}>
        {node.emptyText ?? "No rows"}
      </Text>
    );
  }

  return (
    <ScrollView layout={{ flexDirection: "row" }}>
      <View
        layout={{ flexDirection: "column", borderWidth: 1, minWidth: 300 }}
        style={{ borderColor: ctx.palette.border, cornerRadius: Math.min(ctx.radius, 10) }}
      >
        <View
          layout={{ flexDirection: "row", paddingHorizontal: 10, paddingVertical: 8, gap: 10 }}
          style={{ background: ctx.palette.elevated }}
        >
          {columns.map((col) => (
            <Pressable
              key={col.key}
              disabled={!node.sortable}
              onPress={() => {
                if (!node.sortable) return;
                if (sortKey === col.key) setSortAsc((a) => !a);
                else {
                  setSortKey(col.key);
                  setSortAsc(true);
                }
              }}
              layout={{ width: col.width ?? 110 }}
            >
              <Text fontSize={12} fontWeight="semibold" color={ctx.palette.text}>
                {col.label}
                {sortKey === col.key ? (sortAsc ? " ↑" : " ↓") : ""}
              </Text>
            </Pressable>
          ))}
        </View>
        {rows.map((row, rIdx) => (
          <View key={`row-${rIdx}`} layout={{ flexDirection: "column" }}>
            <View layout={{ height: 1 }} style={{ background: ctx.palette.border }} />
            <View
              layout={{ flexDirection: "row", paddingHorizontal: 10, paddingVertical: 8, gap: 10 }}
              style={{ background: ctx.palette.surface }}
            >
              {columns.map((col) => (
                <Text
                  key={col.key}
                  fontSize={12}
                  color={ctx.palette.text}
                  layout={{ width: col.width ?? 110 }}
                >
                  {row[col.key] === undefined || row[col.key] === null ? "" : String(row[col.key])}
                </Text>
              ))}
            </View>
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

function DeclarativeNodeView({
  node,
  depth,
  ctx,
}: {
  readonly node: DeclarativeNode;
  readonly depth: number;
  readonly ctx: RenderContext;
}) {
  if (depth > MAX_RENDER_DEPTH || ctx.budget.remaining <= 0) return null;
  ctx.budget.remaining -= 1;

  const kind = String(node.type ?? node.kind ?? "").trim().toLowerCase() as DeclarativeComponentKind;
  const resolved = resolveDeclarativeNodeStyle(node.style, ctx.palette, ctx.radius);
  const gap = node.gap ?? resolved.gap ?? Math.round(8 * ctx.scale);
  const pad = node.padding ?? resolved.padding;

  const renderChildren = (list: readonly DeclarativeNode[] | undefined) =>
    (list ?? []).map((child, idx) => (
      <DeclarativeNodeView
        key={child.id ?? `${kind}-${idx}`}
        node={child}
        depth={depth + 1}
        ctx={ctx}
      />
    ));

  switch (kind) {
    case "stack":
      return (
        <View
          layout={{
            flexDirection: node.direction === "row" ? "row" : "column",
            gap,
            ...(node.wrap ? { flexWrap: "wrap" } : {}),
            ...(mapAlign(node.align) ? { alignItems: mapAlign(node.align) } : {}),
            ...(mapJustify(node.justify) ? { justifyContent: mapJustify(node.justify) } : {}),
            ...(pad !== undefined ? { padding: pad } : {}),
            ...(resolved.flex !== undefined ? { flex: resolved.flex } : {}),
          }}
          style={{
            ...(resolved.bg ? { background: resolved.bg } : {}),
            ...(resolved.border ? { borderColor: resolved.border } : {}),
            ...(resolved.bg || resolved.border ? { cornerRadius: resolved.radius } : {}),
          }}
        >
          {renderChildren(node.children)}
        </View>
      );

    case "grid": {
      const colCount = typeof node.columns === "number" && node.columns > 0 ? Math.min(4, node.columns) : 2;
      const children = node.children ?? [];
      const rows: DeclarativeNode[][] = [];
      for (let i = 0; i < children.length; i += colCount) {
        rows.push(children.slice(i, i + colCount));
      }
      return (
        <View layout={{ flexDirection: "column", gap }}>
          {rows.map((row, rIdx) => (
            <View key={`grid-r-${rIdx}`} layout={{ flexDirection: "row", gap }}>
              {row.map((child, cIdx) => (
                <View key={child.id ?? `grid-c-${rIdx}-${cIdx}`} layout={{ flex: 1 }}>
                  <DeclarativeNodeView node={child} depth={depth + 1} ctx={ctx} />
                </View>
              ))}
            </View>
          ))}
        </View>
      );
    }

    case "split": {
      const children = node.children ?? [];
      const ratio = typeof node.ratio === "number" && node.ratio > 0 && node.ratio < 1 ? node.ratio : 0.5;
      const firstFlex = Math.round(ratio * 100);
      const secondFlex = 100 - firstFlex;
      return (
        <View
          layout={{
            flexDirection: node.direction === "column" ? "column" : "row",
            gap,
          }}
        >
          {children[0] ? (
            <View layout={{ flex: firstFlex }}>
              <DeclarativeNodeView node={children[0]} depth={depth + 1} ctx={ctx} />
            </View>
          ) : null}
          {children[1] ? (
            <View layout={{ flex: secondFlex }}>
              <DeclarativeNodeView node={children[1]} depth={depth + 1} ctx={ctx} />
            </View>
          ) : null}
        </View>
      );
    }

    case "card":
      return <DeclarativeCardNode node={node} depth={depth} ctx={ctx} />;

    case "tabs":
      return <DeclarativeTabsNode node={node} depth={depth} ctx={ctx} />;

    case "divider":
      return (
        <View
          layout={{ height: 1, width: "100%", marginVertical: Math.round(4 * ctx.scale) }}
          style={{ background: resolved.border ?? ctx.palette.border }}
        />
      );

    case "spacer":
      return <View layout={{ height: node.height ?? Math.round(12 * ctx.scale), flex: resolved.flex }} />;

    case "text": {
      const fontSize =
        node.variant === "title"
          ? 18
          : node.variant === "heading"
            ? 15
            : node.variant === "caption"
              ? 11
              : 13;
      const fontWeight =
        node.weight ??
        (node.variant === "title" || node.variant === "heading" ? "semibold" : "regular");
      const color =
        resolveSemanticToken(node.color, ctx.palette) ??
        resolved.fg ??
        (node.variant === "caption" || node.variant === "subtitle"
          ? ctx.palette.muted
          : ctx.palette.text);
      return (
        <Text fontSize={fontSize} fontWeight={fontWeight} color={color} numberOfLines={0}>
          {node.content ?? node.text ?? ""}
        </Text>
      );
    }

    case "stat": {
      const tone = toneColors(node.tone, ctx.palette);
      const trendGlyph = node.trend === "up" ? "▲ " : node.trend === "down" ? "▼ " : "";
      return (
        <View
          layout={{ flexDirection: "column", gap: 4, padding: Math.round(10 * ctx.scale), borderWidth: 1 }}
          style={{
            background: resolved.bg ?? ctx.palette.surface,
            borderColor: resolved.border ?? ctx.palette.border,
            cornerRadius: resolved.radius,
          }}
        >
          {node.label ? (
            <Text fontSize={11} fontWeight="medium" color={ctx.palette.muted}>
              {node.label}
            </Text>
          ) : null}
          <Text fontSize={20} fontWeight="bold" color={resolved.fg ?? ctx.palette.text}>
            {node.value !== undefined ? String(node.value) : "—"}
          </Text>
          {node.delta ? (
            <Text fontSize={11} fontWeight="medium" color={tone.fg}>
              {`${trendGlyph}${node.delta}`}
            </Text>
          ) : null}
        </View>
      );
    }

    case "badge": {
      const tone = toneColors(node.tone, ctx.palette);
      return (
        <View
          layout={{
            paddingHorizontal: 8,
            paddingVertical: 3,
            alignSelf: "flex-start",
            borderWidth: 1,
          }}
          style={{
            background: resolved.bg ?? tone.bg,
            borderColor: resolved.border ?? tone.border,
            cornerRadius: 999,
          }}
        >
          <Text fontSize={11} fontWeight="semibold" color={resolved.fg ?? tone.fg}>
            {node.label ?? node.text ?? ""}
          </Text>
        </View>
      );
    }

    case "progress": {
      const max = typeof node.max === "number" && node.max > 0 ? node.max : 100;
      const rawVal = typeof node.value === "number" ? node.value : 0;
      const ratio = rawVal <= 1 && max === 100 ? rawVal : rawVal / max;
      const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
      const tone = toneColors(node.tone ?? "accent", ctx.palette);
      return (
        <View layout={{ flexDirection: "column", gap: 4 }}>
          {node.label ? (
            <View layout={{ flexDirection: "row", justifyContent: "space-between" }}>
              <Text fontSize={12} color={ctx.palette.muted}>
                {node.label}
              </Text>
              <Text fontSize={12} fontWeight="medium" color={ctx.palette.text}>
                {`${pct}%`}
              </Text>
            </View>
          ) : null}
          <View
            layout={{ height: 7, width: "100%", overflow: "hidden" }}
            style={{ background: ctx.palette.elevated, cornerRadius: 999 }}
          >
            <View
              layout={{ height: 7, width: `${pct}%` }}
              style={{ background: tone.border, cornerRadius: 999 }}
            />
          </View>
        </View>
      );
    }

    case "list":
      return <DeclarativeListNode node={node} ctx={ctx} />;

    case "table":
      return <DeclarativeTableNode node={node} ctx={ctx} />;

    case "kv": {
      const entries = Array.isArray(node.entries) ? node.entries : [];
      return (
        <View
          layout={{ flexDirection: "column", gap: 6, padding: Math.round(10 * ctx.scale), borderWidth: 1 }}
          style={{
            background: resolved.bg ?? ctx.palette.surface,
            borderColor: resolved.border ?? ctx.palette.border,
            cornerRadius: resolved.radius,
          }}
        >
          {entries.map((entry, idx) => {
            const valColor = entry.tone
              ? toneColors(entry.tone, ctx.palette).fg
              : ctx.palette.text;
            return (
              <View
                key={`${entry.key}-${idx}`}
                layout={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}
              >
                <Text fontSize={12} color={ctx.palette.muted} layout={{ flexShrink: 0 }}>
                  {entry.key}
                </Text>
                <Text fontSize={12} fontWeight="medium" color={valColor} textAlign="end" layout={{ flex: 1 }}>
                  {entry.value}
                </Text>
              </View>
            );
          })}
        </View>
      );
    }

    case "code":
      return (
        <View
          layout={{ flexDirection: "column", gap: 6, padding: 10, borderWidth: 1 }}
          style={{
            background: resolved.bg ?? ctx.palette.elevated,
            borderColor: resolved.border ?? ctx.palette.border,
            cornerRadius: Math.min(resolved.radius, 10),
          }}
        >
          {node.language ? (
            <Text fontSize={10} fontWeight="semibold" color={ctx.palette.muted}>
              {node.language.toUpperCase()}
            </Text>
          ) : null}
          <ScrollView layout={{ flexDirection: "row" }}>
            <Text fontSize={12} color={resolved.fg ?? ctx.palette.text}>
              {node.content ?? node.text ?? ""}
            </Text>
          </ScrollView>
        </View>
      );

    case "markdown": {
      const raw = node.content ?? node.text ?? "";
      const lines = raw.split("\n");
      return (
        <View layout={{ flexDirection: "column", gap: 4 }}>
          {lines.map((line, idx) => {
            const trimmed = line.trim();
            if (!trimmed) return <View key={`md-${idx}`} layout={{ height: 4 }} />;
            if (trimmed.startsWith("### ")) {
              return (
                <Text key={`md-${idx}`} fontSize={14} fontWeight="semibold" color={ctx.palette.text}>
                  {trimmed.slice(4)}
                </Text>
              );
            }
            if (trimmed.startsWith("## ")) {
              return (
                <Text key={`md-${idx}`} fontSize={15} fontWeight="bold" color={ctx.palette.text}>
                  {trimmed.slice(3)}
                </Text>
              );
            }
            if (trimmed.startsWith("# ")) {
              return (
                <Text key={`md-${idx}`} fontSize={17} fontWeight="bold" color={ctx.palette.text}>
                  {trimmed.slice(2)}
                </Text>
              );
            }
            if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
              return (
                <Text key={`md-${idx}`} fontSize={13} color={ctx.palette.text} numberOfLines={0}>
                  {`• ${trimmed.slice(2)}`}
                </Text>
              );
            }
            return (
              <Text key={`md-${idx}`} fontSize={13} color={ctx.palette.text} numberOfLines={0}>
                {line}
              </Text>
            );
          })}
        </View>
      );
    }

    case "diff": {
      const patch = node.patch ?? node.content ?? node.text ?? "";
      const lines = patch.split("\n");
      return (
        <ScrollView layout={{ flexDirection: "row" }}>
          <View
            layout={{ flexDirection: "column", borderWidth: 1, minWidth: 300, overflow: "hidden" }}
            style={{ borderColor: ctx.palette.border, cornerRadius: Math.min(resolved.radius, 10) }}
          >
            {lines.map((line, idx) => {
              const isAdd = line.startsWith("+") && !line.startsWith("+++");
              const isDel = line.startsWith("-") && !line.startsWith("---");
              const isHunk = line.startsWith("@@");
              const bg = isAdd
                ? ctx.palette.diffAdd
                : isDel
                  ? ctx.palette.diffDel
                  : isHunk
                    ? ctx.palette.elevated
                    : ctx.palette.surface;
              const fg = isAdd
                ? ctx.palette.success
                : isDel
                  ? ctx.palette.danger
                  : isHunk
                    ? ctx.palette.accent
                    : ctx.palette.text;
              return (
                <View key={`diff-${idx}`} layout={{ paddingHorizontal: 8, paddingVertical: 2 }} style={{ background: bg }}>
                  <Text fontSize={11} color={fg}>
                    {line || " "}
                  </Text>
                </View>
              );
            })}
          </View>
        </ScrollView>
      );
    }

    case "chart": {
      const series = Array.isArray(node.series) ? node.series : [];
      const maxVal = series.reduce((m, s) => Math.max(m, Math.abs(s.value)), 0) || 1;
      const chartHeight = node.height ?? 96;
      const isSparkline = node.chartKind === "sparkline";
      return (
        <View
          layout={{ flexDirection: "column", gap: 6, padding: 10, borderWidth: 1 }}
          style={{
            background: resolved.bg ?? ctx.palette.surface,
            borderColor: resolved.border ?? ctx.palette.border,
            cornerRadius: resolved.radius,
          }}
        >
          {node.title ? (
            <Text fontSize={12} fontWeight="semibold" color={ctx.palette.text}>
              {node.title}
            </Text>
          ) : null}
          <View
            layout={{
              flexDirection: "row",
              alignItems: "flex-end",
              gap: isSparkline ? 3 : 8,
              height: chartHeight,
            }}
          >
            {series.map((point, idx) => {
              const barHeight = Math.max(4, Math.round((Math.abs(point.value) / maxVal) * (chartHeight - (isSparkline ? 4 : 22))));
              const barColor = resolveSemanticToken(point.color, ctx.palette) ?? ctx.palette.accent;
              return (
                <View
                  key={`${point.label}-${idx}`}
                  layout={{ flex: 1, alignItems: "center", justifyContent: "flex-end", gap: 4 }}
                >
                  <View
                    layout={{ width: isSparkline ? "100%" : 18, height: barHeight }}
                    style={{ background: barColor, cornerRadius: 4 }}
                  />
                  {!isSparkline ? (
                    <Text fontSize={10} color={ctx.palette.muted} numberOfLines={1}>
                      {point.label}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>
        </View>
      );
    }

    case "empty":
      return (
        <View
          layout={{
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
            padding: 20,
            borderWidth: 1,
          }}
          style={{
            background: resolved.bg ?? ctx.palette.surface,
            borderColor: resolved.border ?? ctx.palette.border,
            cornerRadius: resolved.radius,
          }}
        >
          {node.title ? (
            <Text fontSize={14} fontWeight="semibold" color={ctx.palette.text} textAlign="center">
              {node.title}
            </Text>
          ) : null}
          {node.description || node.text ? (
            <Text fontSize={12} color={ctx.palette.muted} textAlign="center" numberOfLines={0}>
              {node.description ?? node.text}
            </Text>
          ) : null}
          {node.action && node.label ? (
            <Pressable
              disabled={ctx.disabled}
              onPress={() => ctx.fireAction(node.action!, node.payload)}
              layout={{ paddingHorizontal: 14, paddingVertical: 8, marginTop: 4 }}
              style={{ background: ctx.palette.accent, cornerRadius: 8 }}
            >
              <Text fontSize={12} fontWeight="semibold" color={ctx.palette.accentFg}>
                {node.label}
              </Text>
            </Pressable>
          ) : null}
        </View>
      );

    case "button": {
      const tone = toneColors(node.tone ?? (node.variant === "primary" ? "accent" : "neutral"), ctx.palette);
      const isDisabled = ctx.disabled || Boolean(node.disabled);
      return (
        <Pressable
          disabled={isDisabled}
          onPress={() => {
            if (!isDisabled && node.action) {
              ctx.fireAction(node.action, node.payload);
            }
          }}
          layout={{
            paddingHorizontal: 14,
            paddingVertical: 10,
            minHeight: Math.max(44, resolved.minHeight ?? 44),
            alignItems: "center",
            justifyContent: "center",
            alignSelf: resolved.alignSelf ?? "flex-start",
            borderWidth: 1,
          }}
          style={{
            background: resolved.bg ?? tone.bg,
            borderColor: resolved.border ?? tone.border,
            cornerRadius: Math.min(resolved.radius, 12),
            opacity: isDisabled ? 0.5 : 1,
          }}
        >
          <Text fontSize={13} fontWeight="semibold" color={resolved.fg ?? tone.fg}>
            {node.label ?? node.text ?? "Action"}
          </Text>
        </Pressable>
      );
    }

    case "actions":
      return (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap }}>
          {renderChildren(node.children)}
        </View>
      );

    case "input": {
      const fieldName = node.name?.trim() ?? "";
      const current = fieldName ? String(ctx.formValues[fieldName] ?? "") : String(node.value ?? "");
      return (
        <View layout={{ flexDirection: "column", gap: 4 }}>
          {node.label ? (
            <Text fontSize={12} fontWeight="medium" color={ctx.palette.muted}>
              {node.label}
            </Text>
          ) : null}
          <TextInput
            defaultValue={current}
            placeholder={node.placeholder ?? ""}
            onTextChanged={(e) => {
              if (fieldName) ctx.setField(fieldName, e.text);
            }}
            layout={{
              minHeight: node.multiline ? 84 : 44,
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderWidth: 1,
            }}
            style={{
              background: resolved.bg ?? ctx.palette.elevated,
              borderColor: resolved.border ?? ctx.palette.border,
              cornerRadius: Math.min(resolved.radius, 10),
            }}
          />
        </View>
      );
    }

    case "select": {
      const fieldName = node.name?.trim() ?? "";
      const options: readonly DeclarativeSelectOption[] = Array.isArray(node.options) ? node.options : [];
      const current = fieldName ? String(ctx.formValues[fieldName] ?? "") : String(node.value ?? "");
      return (
        <View layout={{ flexDirection: "column", gap: 6 }}>
          {node.label ? (
            <Text fontSize={12} fontWeight="medium" color={ctx.palette.muted}>
              {node.label}
            </Text>
          ) : null}
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {options.map((opt) => {
              const selected = current === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  disabled={ctx.disabled}
                  onPress={() => {
                    if (fieldName) ctx.setField(fieldName, opt.value);
                  }}
                  layout={{
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    minHeight: 44,
                    justifyContent: "center",
                    borderWidth: 1,
                  }}
                  style={{
                    background: selected ? ctx.palette.accent : ctx.palette.elevated,
                    borderColor: selected ? ctx.palette.accent : ctx.palette.border,
                    cornerRadius: 999,
                  }}
                >
                  <Text
                    fontSize={12}
                    fontWeight={selected ? "semibold" : "medium"}
                    color={selected ? ctx.palette.accentFg : ctx.palette.text}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      );
    }

    case "toggle": {
      const fieldName = node.name?.trim() ?? "";
      const checked = fieldName ? Boolean(ctx.formValues[fieldName]) : Boolean(node.checked);
      return (
        <Pressable
          disabled={ctx.disabled}
          onPress={() => {
            const next = !checked;
            if (fieldName) ctx.setField(fieldName, next);
            if (node.action) ctx.fireAction(node.action, { ...(node.payload ?? {}), [fieldName || "checked"]: next });
          }}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            minHeight: 44,
            gap: 10,
          }}
        >
          <Text fontSize={13} color={ctx.palette.text} layout={{ flex: 1 }}>
            {node.label ?? node.text ?? fieldName}
          </Text>
          <View
            layout={{
              width: 44,
              height: 26,
              padding: 3,
              justifyContent: "center",
              alignItems: checked ? "flex-end" : "flex-start",
              borderWidth: 1,
            }}
            style={{
              background: checked ? ctx.palette.accent : ctx.palette.elevated,
              borderColor: checked ? ctx.palette.accent : ctx.palette.border,
              cornerRadius: 999,
            }}
          >
            <View
              layout={{ width: 18, height: 18 }}
              style={{
                background: checked ? ctx.palette.accentFg : ctx.palette.muted,
                cornerRadius: 999,
              }}
            />
          </View>
        </Pressable>
      );
    }

    case "form":
      return (
        <View layout={{ flexDirection: "column", gap: Math.round(10 * ctx.scale) }}>
          {renderChildren(node.fields)}
          {renderChildren(node.children)}
          {node.submitAction ? (
            <Pressable
              disabled={ctx.disabled}
              onPress={() => ctx.fireAction(node.submitAction!, { ...(node.payload ?? {}), values: ctx.formValues })}
              layout={{
                paddingHorizontal: 16,
                paddingVertical: 11,
                minHeight: 44,
                alignItems: "center",
                justifyContent: "center",
              }}
              style={{ background: ctx.palette.accent, cornerRadius: Math.min(ctx.radius, 12) }}
            >
              <Text fontSize={13} fontWeight="semibold" color={ctx.palette.accentFg}>
                {node.submitLabel ?? "Submit"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      );

    default:
      return null;
  }
}

/**
 * Native Android/iOS NitroUI renderer for the cross-platform `ui: "components"` schema.
 * Runs `validateDeclarativePanel` before rendering, honors `$token` theme variables and panel
 * overrides, manages interactive local state, and dispatches actions to the connected Falq server.
 */
export function DeclarativePanelView({
  document,
  extId,
  connection,
  onAction,
  disabled = false,
}: DeclarativePanelViewProps) {
  const theme = useTheme();
  const [liveDoc, setLiveDoc] = useState<DeclarativePanelDocument | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const activeDoc = liveDoc ?? document;
  const validation = useMemo(() => validateDeclarativePanel(activeDoc), [activeDoc]);
  const [formValues, setFormValues] = useState<Record<string, string | boolean>>(() =>
    collectInitialFormValues(activeDoc),
  );

  const palette = useMemo(
    () => themeToDeclarativePalette(theme, activeDoc.theme),
    [theme, activeDoc.theme],
  );
  const radius = parseRadius(activeDoc.theme?.radius, 12);
  const scale = densityScale(activeDoc.theme?.density);

  const setField = useCallback((name: string, value: string | boolean) => {
    setFormValues((prev) => applyDeclarativeFormField(prev, name, value));
  }, []);

  const fireAction = useCallback(
    (action: string, payload?: Record<string, unknown>) => {
      const mergedPayload: Record<string, unknown> = {
        ...(payload ?? {}),
        values: formValues,
      };
      if (onAction) {
        setBusy(true);
        Promise.resolve(onAction(action, mergedPayload))
          .then((result) => {
            if (result && result.panel) setLiveDoc(result.panel);
            if (result && result.message) setStatusMessage(result.message);
          })
          .catch((err: unknown) => {
            setStatusMessage(err instanceof Error ? err.message : String(err));
          })
          .finally(() => setBusy(false));
        return;
      }
      const targetExtId = extId ?? activeDoc.id;
      const conn = connection ?? mobileExtensionHost.getLastConnection();
      if (!targetExtId || !conn) return;
      setBusy(true);
      void dispatchDeclarativePanelAction({
        connection: conn,
        extId: targetExtId,
        action,
        payload,
        formValues,
      })
        .then((res) => {
          if (res.panel) setLiveDoc(res.panel);
          if (res.message) setStatusMessage(res.message);
        })
        .catch((err: unknown) => {
          setStatusMessage(err instanceof Error ? err.message : String(err));
        })
        .finally(() => setBusy(false));
    },
    [activeDoc.id, connection, extId, formValues, onAction],
  );

  if (!validation.ok) {
    const errors = validation.diagnostics.filter((d) => d.severity === "error");
    return (
      <View
        layout={{ flexDirection: "column", gap: 6, padding: 12, borderWidth: 1 }}
        style={{
          background: palette.diffDel,
          borderColor: palette.danger,
          cornerRadius: radius,
        }}
      >
        <Text fontSize={13} fontWeight="semibold" color={palette.danger}>
          Invalid declarative panel
        </Text>
        {errors.slice(0, 4).map((diag, idx) => (
          <Text key={`${diag.code}-${idx}`} fontSize={11} color={palette.text} numberOfLines={0}>
            {`${diag.path}: ${diag.message}`}
          </Text>
        ))}
      </View>
    );
  }

  const ctx: RenderContext = {
    palette,
    radius,
    scale,
    formValues,
    setField,
    fireAction,
    disabled: disabled || busy,
    budget: { remaining: MAX_RENDER_NODES },
  };

  return (
    <View layout={{ flexDirection: "column", gap: Math.round(10 * scale) }}>
      {activeDoc.title || activeDoc.subtitle ? (
        <View layout={{ flexDirection: "column", gap: 2 }}>
          {activeDoc.title ? (
            <Text fontSize={16} fontWeight="bold" color={palette.text}>
              {activeDoc.title}
            </Text>
          ) : null}
          {activeDoc.subtitle ? (
            <Text fontSize={12} color={palette.muted}>
              {activeDoc.subtitle}
            </Text>
          ) : null}
        </View>
      ) : null}
      {activeDoc.body ? (
        <DeclarativeNodeView node={activeDoc.body} depth={0} ctx={ctx} />
      ) : Array.isArray(activeDoc.children) ? (
        <View layout={{ flexDirection: "column", gap: Math.round(8 * scale) }}>
          {activeDoc.children.map((child, idx) => (
            <DeclarativeNodeView
              key={child.id ?? `root-${idx}`}
              node={child}
              depth={0}
              ctx={ctx}
            />
          ))}
        </View>
      ) : (
        <DeclarativeNodeView node={activeDoc as unknown as DeclarativeNode} depth={0} ctx={ctx} />
      )}
      {statusMessage ? (
        <Text fontSize={11} color={palette.muted}>
          {statusMessage}
        </Text>
      ) : null}
    </View>
  );
}
