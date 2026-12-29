import {
  type DeclarativeChartSeries,
  type DeclarativeNode,
  type DeclarativePanelDocument,
  type DeclarativeStyle,
  type DeclarativeTabItem,
  type DeclarativeTableColumn,
  type DeclarativeThemePalette,
  deriveWcagThemePreview,
  resolveSemanticToken,
  validateDeclarativePanel,
} from "@falq/client-runtime/plugins";
import {
  ArrowDownIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  SearchIcon,
  TrendingDownIcon,
  TrendingUpIcon,
} from "lucide-react";
import { type CSSProperties, type ReactNode, useMemo, useState } from "react";

export interface DeclarativePanelRendererProps {
  readonly document: DeclarativePanelDocument;
  readonly palette?: DeclarativeThemePalette;
  readonly mode?: "dark" | "light";
  readonly onAction?: (
    action: string,
    payload?: Record<string, unknown>,
    formValues?: Record<string, unknown>,
  ) => void | Promise<void>;
  readonly showValidationWarnings?: boolean;
  readonly className?: string;
}

const DENSITY_SCALE = {
  compact: { pad: 8, gap: 6, fontSize: 12 },
  comfortable: { pad: 12, gap: 10, fontSize: 13 },
  spacious: { pad: 16, gap: 14, fontSize: 14 },
} as const;

function buildEffectivePalette(
  doc: DeclarativePanelDocument,
  basePalette?: DeclarativeThemePalette,
  mode: "dark" | "light" = "dark",
): DeclarativeThemePalette {
  const defaultPreview = deriveWcagThemePreview(
    doc.theme?.surface ?? (mode === "dark" ? "#141418" : "#f8fafc"),
    doc.theme?.accent ?? "#3b82f6",
    mode,
  );
  const base = basePalette ?? defaultPreview.palette;
  const overrides = doc.theme;
  if (!overrides) return base;
  return {
    ...base,
    ...(overrides.surface ? { surface: overrides.surface } : {}),
    ...(overrides.elevated ? { elevated: overrides.elevated } : {}),
    ...(overrides.accent ? { accent: overrides.accent } : {}),
    ...(overrides.text ? { text: overrides.text } : {}),
    ...(overrides.muted ? { muted: overrides.muted } : {}),
    ...(overrides.border ? { border: overrides.border } : {}),
  };
}

function resolveNodeCss(
  style: DeclarativeStyle | undefined,
  palette: DeclarativeThemePalette,
  defaultRadius: string | number,
): CSSProperties {
  if (!style) return {};
  const css: CSSProperties = {};
  if (style.bg) css.backgroundColor = resolveSemanticToken(style.bg, palette);
  if (style.fg) css.color = resolveSemanticToken(style.fg, palette);
  if (style.border) css.borderColor = resolveSemanticToken(style.border, palette);
  if (style.radius !== undefined) {
    css.borderRadius = typeof style.radius === "number" ? `${style.radius}px` : style.radius;
  } else if (style.bg || style.border) {
    css.borderRadius = typeof defaultRadius === "number" ? `${defaultRadius}px` : defaultRadius;
  }
  if (style.padding !== undefined) css.padding = `${style.padding}px`;
  if (style.gap !== undefined) css.gap = `${style.gap}px`;
  if (style.flex !== undefined) css.flex = style.flex;
  if (style.width !== undefined) css.width = `${style.width}px`;
  if (style.minWidth !== undefined) css.minWidth = `${style.minWidth}px`;
  if (style.maxWidth !== undefined) css.maxWidth = `${style.maxWidth}px`;
  if (style.minHeight !== undefined) css.minHeight = `${style.minHeight}px`;
  if (style.alignSelf !== undefined) css.alignSelf = style.alignSelf;
  return css;
}

function toneColor(
  tone: DeclarativeNode["tone"] | string | undefined,
  palette: DeclarativeThemePalette,
): string {
  switch (tone) {
    case "accent":
      return palette.accent;
    case "success":
      return palette.success;
    case "warning":
      return palette.warning;
    case "danger":
      return palette.danger;
    default:
      return palette.muted;
  }
}

function collectInitialFormValues(node: DeclarativeNode | undefined, out: Record<string, unknown>) {
  if (!node) return;
  const kind = (node.type ?? node.kind ?? "").toLowerCase();
  if ((kind === "input" || kind === "select") && node.name) {
    out[node.name] = node.value ?? "";
  } else if (kind === "toggle" && node.name) {
    out[node.name] = Boolean(node.checked ?? node.value ?? false);
  }
  node.children?.forEach((c) => collectInitialFormValues(c, out));
  node.fields?.forEach((f) => collectInitialFormValues(f, out));
  if (kind === "tabs" && Array.isArray(node.items)) {
    for (const item of node.items) {
      if (item && typeof item === "object" && "content" in item) {
        collectInitialFormValues((item as DeclarativeTabItem).content, out);
      }
    }
  }
  if (node.footer) collectInitialFormValues(node.footer, out);
}

function alignToFlex(align?: DeclarativeNode["align"]): CSSProperties["alignItems"] {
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

function justifyToFlex(justify?: DeclarativeNode["justify"]): CSSProperties["justifyContent"] {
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
  readonly density: (typeof DENSITY_SCALE)[keyof typeof DENSITY_SCALE];
  readonly radius: number | string;
  readonly formValues: Record<string, unknown>;
  readonly setFieldValue: (name: string, value: unknown) => void;
  readonly fireAction: (action: string, payload?: Record<string, unknown>) => void;
}

function DeclarativeChart({
  chartKind = "bar",
  series,
  height = 120,
  palette,
}: {
  readonly chartKind?: "bar" | "line" | "sparkline";
  readonly series: ReadonlyArray<DeclarativeChartSeries>;
  readonly height?: number;
  readonly palette: DeclarativeThemePalette;
}) {
  if (series.length === 0) {
    return (
      <div className="text-xs" style={{ color: palette.muted }}>
        No chart data
      </div>
    );
  }
  const maxVal = Math.max(1, ...series.map((s) => Math.abs(s.value)));

  if (chartKind === "bar") {
    return (
      <div className="flex flex-col gap-1.5" style={{ minHeight: `${height}px` }}>
        {series.map((item, idx) => {
          const pct = Math.max(2, Math.round((Math.abs(item.value) / maxVal) * 100));
          const barColor =
            resolveSemanticToken(item.color, palette) ?? palette.accent;
          return (
            <div key={`${item.label}-${idx}`} className="flex items-center gap-2 text-xs">
              <span className="w-24 shrink-0 truncate" style={{ color: palette.muted }}>
                {item.label}
              </span>
              <div
                className="h-3 flex-1 overflow-hidden rounded"
                style={{ backgroundColor: palette.elevated }}
              >
                <div
                  className="h-full rounded transition-all"
                  style={{ width: `${pct}%`, backgroundColor: barColor }}
                />
              </div>
              <span className="w-12 shrink-0 text-right font-mono" style={{ color: palette.text }}>
                {item.value}
              </span>
            </div>
          );
        })}
      </div>
    );
  }

  const width = 320;
  const padY = 10;
  const usableH = Math.max(24, height - padY * 2);
  const stepX = series.length > 1 ? width / (series.length - 1) : width;
  const points = series
    .map((item, i) => {
      const x = Math.round(i * stepX);
      const y = Math.round(padY + usableH - (item.value / maxVal) * usableH);
      return `${x},${y}`;
    })
    .join(" ");

  return (
    <div className="flex flex-col gap-1">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full overflow-visible"
        style={{ height: `${height}px` }}
        role="img"
        aria-label={`${chartKind} chart`}
      >
        <polyline
          fill="none"
          stroke={palette.accent}
          strokeWidth={chartKind === "sparkline" ? 2 : 2.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          points={points}
        />
        {chartKind === "line" &&
          series.map((item, i) => {
            const x = Math.round(i * stepX);
            const y = Math.round(padY + usableH - (item.value / maxVal) * usableH);
            return (
              <circle
                key={`${item.label}-${i}`}
                cx={x}
                cy={y}
                r={3}
                fill={resolveSemanticToken(item.color, palette) ?? palette.accent}
              />
            );
          })}
      </svg>
      {chartKind === "line" && (
        <div className="flex justify-between text-[11px]" style={{ color: palette.muted }}>
          {series.map((item, i) => (
            <span key={`${item.label}-${i}`} className="truncate">
              {item.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function DeclarativeCardNode({
  node,
  ctx,
  renderNode,
}: {
  readonly node: DeclarativeNode;
  readonly ctx: RenderContext;
  readonly renderNode: (n: DeclarativeNode, key: string) => ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(Boolean(node.defaultCollapsed));
  const styleCss = resolveNodeCss(node.style, ctx.palette, ctx.radius);
  return (
    <div
      className="border transition-colors"
      style={{
        backgroundColor: ctx.palette.surface,
        borderColor: ctx.palette.border,
        borderRadius: typeof ctx.radius === "number" ? `${ctx.radius}px` : ctx.radius,
        padding: `${node.padding ?? ctx.density.pad}px`,
        ...styleCss,
      }}
    >
      {(node.title || node.subtitle || node.collapsible) && (
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="min-w-0">
            {node.title && (
              <div className="truncate font-semibold" style={{ color: ctx.palette.text }}>
                {node.title}
              </div>
            )}
            {node.subtitle && (
              <div className="truncate text-xs" style={{ color: ctx.palette.muted }}>
                {node.subtitle}
              </div>
            )}
          </div>
          {node.collapsible && (
            <button
              type="button"
              onClick={() => setCollapsed((c) => !c)}
              className="rounded p-1 hover:opacity-80"
              style={{ color: ctx.palette.muted }}
              aria-label={collapsed ? "Expand card" : "Collapse card"}
            >
              {collapsed ? (
                <ChevronRightIcon className="h-4 w-4" />
              ) : (
                <ChevronDownIcon className="h-4 w-4" />
              )}
            </button>
          )}
        </div>
      )}
      {!collapsed && (
        <div className="flex flex-col" style={{ gap: `${node.gap ?? ctx.density.gap}px` }}>
          {node.children?.map((child, idx) => renderNode(child, `${node.id ?? "card"}-${idx}`))}
          {node.footer && (
            <div className="mt-2 border-t pt-2" style={{ borderColor: ctx.palette.border }}>
              {renderNode(node.footer, `${node.id ?? "card"}-footer`)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function DeclarativeTabsNode({
  node,
  ctx,
  renderNode,
}: {
  readonly node: DeclarativeNode;
  readonly ctx: RenderContext;
  readonly renderNode: (n: DeclarativeNode, key: string) => ReactNode;
}) {
  const tabs = useMemo(
    () =>
      (node.items ?? []).filter(
        (item): item is DeclarativeTabItem =>
          Boolean(item) && typeof item === "object" && "id" in item && "content" in item,
      ),
    [node.items],
  );
  const [activeId, setActiveId] = useState<string>(node.activeTab ?? tabs[0]?.id ?? "");
  const activeTab = tabs.find((t) => t.id === activeId) ?? tabs[0];
  const styleCss = resolveNodeCss(node.style, ctx.palette, ctx.radius);

  return (
    <div className="flex flex-col gap-2" style={styleCss}>
      <div
        className="flex flex-wrap items-center gap-1 border-b pb-1"
        style={{ borderColor: ctx.palette.border }}
      >
        {tabs.map((tab) => {
          const isActive = tab.id === activeTab?.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveId(tab.id)}
              className="flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors"
              style={{
                backgroundColor: isActive ? ctx.palette.accent : "transparent",
                color: isActive ? ctx.palette.accentFg : ctx.palette.muted,
              }}
            >
              <span>{tab.label}</span>
              {tab.badge && (
                <span
                  className="rounded-full px-1.5 py-0.5 text-[10px]"
                  style={{
                    backgroundColor: isActive ? "rgba(0,0,0,0.2)" : ctx.palette.elevated,
                    color: isActive ? ctx.palette.accentFg : ctx.palette.text,
                  }}
                >
                  {tab.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>
      {activeTab && renderNode(activeTab.content, `${node.id ?? "tabs"}-${activeTab.id}`)}
    </div>
  );
}

function DeclarativeListNode({
  node,
  ctx,
}: {
  readonly node: DeclarativeNode;
  readonly ctx: RenderContext;
}) {
  const [query, setQuery] = useState("");
  const items = node.items ?? [];
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => {
      if (typeof item === "string") return item.toLowerCase().includes(q);
      return JSON.stringify(item).toLowerCase().includes(q);
    });
  }, [items, query]);
  const styleCss = resolveNodeCss(node.style, ctx.palette, ctx.radius);

  return (
    <div className="flex flex-col gap-2" style={styleCss}>
      {node.searchable && (
        <div
          className="flex items-center gap-1.5 rounded border px-2 py-1"
          style={{
            borderColor: ctx.palette.border,
            backgroundColor: ctx.palette.elevated,
          }}
        >
          <SearchIcon className="h-3.5 w-3.5 shrink-0" style={{ color: ctx.palette.muted }} />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={node.placeholder ?? "Filter list..."}
            className="w-full bg-transparent text-xs outline-none"
            style={{ color: ctx.palette.text }}
          />
        </div>
      )}
      {filtered.length === 0 ? (
        <div className="py-3 text-center text-xs" style={{ color: ctx.palette.muted }}>
          {node.emptyText ?? "No items"}
        </div>
      ) : (
        <div className="flex flex-col divide-y" style={{ borderColor: ctx.palette.border }}>
          {filtered.map((item, idx) => {
            if (typeof item === "string") {
              return (
                <div
                  key={`item-${idx}`}
                  className="py-1.5 text-xs"
                  style={{ color: ctx.palette.text, borderColor: ctx.palette.border }}
                >
                  {item}
                </div>
              );
            }
            const rec = item as Record<string, unknown>;
            const label = String(rec.title ?? rec.label ?? rec.name ?? rec.id ?? `Item ${idx + 1}`);
            const subtitle =
              typeof rec.subtitle === "string"
                ? rec.subtitle
                : typeof rec.description === "string"
                  ? rec.description
                  : undefined;
            const badge = typeof rec.badge === "string" ? rec.badge : undefined;
            const itemAction =
              typeof rec.action === "string" ? rec.action : node.action;
            return (
              <div
                key={`item-${String(rec.id ?? idx)}`}
                className="flex items-center justify-between gap-2 py-1.5"
                style={{ borderColor: ctx.palette.border }}
              >
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium" style={{ color: ctx.palette.text }}>
                    {label}
                  </div>
                  {subtitle && (
                    <div className="truncate text-[11px]" style={{ color: ctx.palette.muted }}>
                      {subtitle}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {badge && (
                    <span
                      className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                      style={{ backgroundColor: ctx.palette.elevated, color: ctx.palette.muted }}
                    >
                      {badge}
                    </span>
                  )}
                  {itemAction && (
                    <button
                      type="button"
                      onClick={() => ctx.fireAction(itemAction, { ...node.payload, item: rec })}
                      className="rounded px-2 py-0.5 text-[11px] font-medium"
                      style={{ backgroundColor: ctx.palette.accent, color: ctx.palette.accentFg }}
                    >
                      Open
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function DeclarativeTableNode({
  node,
  ctx,
}: {
  readonly node: DeclarativeNode;
  readonly ctx: RenderContext;
}) {
  const columns: ReadonlyArray<DeclarativeTableColumn> = useMemo(() => {
    if (Array.isArray(node.columns)) return node.columns;
    const first = node.rows?.[0];
    if (!first) return [];
    return Object.keys(first).map((key) => ({ key, label: key }));
  }, [node.columns, node.rows]);

  const [sortKey, setSortKey] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");

  const rows = useMemo(() => {
    const base = [...(node.rows ?? [])];
    if (!sortKey) return base;
    return base.sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      const cmp =
        typeof av === "number" && typeof bv === "number"
          ? av - bv
          : String(av ?? "").localeCompare(String(bv ?? ""));
      return sortDir === "asc" ? cmp : -cmp;
    });
  }, [node.rows, sortKey, sortDir]);

  const toggleSort = (key: string) => {
    if (!node.sortable) return;
    if (sortKey === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
  };

  const styleCss = resolveNodeCss(node.style, ctx.palette, ctx.radius);
  return (
    <div
      className="overflow-x-auto rounded border"
      style={{ borderColor: ctx.palette.border, ...styleCss }}
    >
      <table className="w-full border-collapse text-xs">
        <thead>
          <tr style={{ backgroundColor: ctx.palette.elevated, color: ctx.palette.muted }}>
            {columns.map((col) => (
              <th
                key={col.key}
                style={{
                  textAlign: col.align ?? "left",
                  width: col.width ? `${col.width}px` : undefined,
                  borderColor: ctx.palette.border,
                }}
                className="border-b px-2.5 py-1.5 font-medium"
              >
                {node.sortable ? (
                  <button
                    type="button"
                    onClick={() => toggleSort(col.key)}
                    className="inline-flex items-center gap-1 hover:opacity-80"
                  >
                    <span>{col.label}</span>
                    {sortKey === col.key ? (
                      sortDir === "asc" ? (
                        <ArrowUpIcon className="h-3 w-3" />
                      ) : (
                        <ArrowDownIcon className="h-3 w-3" />
                      )
                    ) : (
                      <ArrowUpDownIcon className="h-3 w-3 opacity-50" />
                    )}
                  </button>
                ) : (
                  col.label
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td
                colSpan={Math.max(1, columns.length)}
                className="px-2.5 py-3 text-center"
                style={{ color: ctx.palette.muted }}
              >
                {node.emptyText ?? "No rows"}
              </td>
            </tr>
          ) : (
            rows.map((row, rIdx) => (
              <tr
                key={`row-${rIdx}`}
                onClick={
                  node.action
                    ? () => ctx.fireAction(node.action!, { ...node.payload, row })
                    : undefined
                }
                className={node.action ? "cursor-pointer hover:opacity-90" : undefined}
                style={{ borderColor: ctx.palette.border, color: ctx.palette.text }}
              >
                {columns.map((col) => (
                  <td
                    key={col.key}
                    style={{ textAlign: col.align ?? "left", borderColor: ctx.palette.border }}
                    className="border-b px-2.5 py-1.5"
                  >
                    {String(row[col.key] ?? "")}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}

function DeclarativeCodeNode({
  node,
  ctx,
}: {
  readonly node: DeclarativeNode;
  readonly ctx: RenderContext;
}) {
  const [copied, setCopied] = useState(false);
  const text = node.content ?? node.text ?? "";
  const styleCss = resolveNodeCss(node.style, ctx.palette, ctx.radius);
  const handleCopy = () => {
    void navigator.clipboard?.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div
      className="relative overflow-hidden rounded border"
      style={{
        backgroundColor: ctx.palette.elevated,
        borderColor: ctx.palette.border,
        ...styleCss,
      }}
    >
      {(node.language || node.copyable) && (
        <div
          className="flex items-center justify-between border-b px-2.5 py-1 text-[11px]"
          style={{ borderColor: ctx.palette.border, color: ctx.palette.muted }}
        >
          <span className="font-mono">{node.language ?? "code"}</span>
          {node.copyable && (
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1 hover:opacity-80"
            >
              {copied ? <CheckIcon className="h-3 w-3" /> : <CopyIcon className="h-3 w-3" />}
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
          )}
        </div>
      )}
      <pre
        className="overflow-x-auto p-2.5 font-mono text-xs leading-relaxed"
        style={{ color: ctx.palette.text }}
      >
        {text}
      </pre>
    </div>
  );
}

export function DeclarativePanelRenderer({
  document,
  palette: customPalette,
  mode = "dark",
  onAction,
  showValidationWarnings = false,
  className = "",
}: DeclarativePanelRendererProps) {
  const palette = useMemo(
    () => buildEffectivePalette(document, customPalette, mode),
    [document, customPalette, mode],
  );
  const densityKey = document.theme?.density ?? "comfortable";
  const density = DENSITY_SCALE[densityKey] ?? DENSITY_SCALE.comfortable;
  const radius = document.theme?.radius ?? 8;

  const initialFormValues = useMemo(() => {
    const out: Record<string, unknown> = {};
    if (document.body) collectInitialFormValues(document.body, out);
    document.children?.forEach((c) => collectInitialFormValues(c, out));
    return out;
  }, [document]);

  const [formValues, setFormValues] = useState<Record<string, unknown>>(initialFormValues);

  const validation = useMemo(
    () => (showValidationWarnings ? validateDeclarativePanel(document) : null),
    [document, showValidationWarnings],
  );

  const ctx: RenderContext = {
    palette,
    density,
    radius,
    formValues,
    setFieldValue: (name, value) => {
      setFormValues((prev) => ({ ...prev, [name]: value }));
    },
    fireAction: (action, payload) => {
      void onAction?.(action, payload, formValues);
    },
  };

  const renderNode = (node: DeclarativeNode, key: string): ReactNode => {
    const kind = (node.type ?? node.kind ?? "text").toLowerCase();
    const styleCss = resolveNodeCss(node.style, palette, radius);

    switch (kind) {
      case "stack": {
        const isRow = node.direction === "row";
        return (
          <div
            key={key}
            style={{
              display: "flex",
              flexDirection: isRow ? "row" : "column",
              flexWrap: node.wrap ? "wrap" : undefined,
              gap: `${node.gap ?? density.gap}px`,
              padding: node.padding !== undefined ? `${node.padding}px` : undefined,
              alignItems: alignToFlex(node.align),
              justifyContent: justifyToFlex(node.justify),
              ...styleCss,
            }}
          >
            {node.children?.map((child, idx) => renderNode(child, `${key}-s${idx}`))}
          </div>
        );
      }

      case "grid": {
        const cols = typeof node.columns === "number" ? Math.max(1, node.columns) : 2;
        return (
          <div
            key={key}
            style={{
              display: "grid",
              gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
              gap: `${node.gap ?? density.gap}px`,
              padding: node.padding !== undefined ? `${node.padding}px` : undefined,
              ...styleCss,
            }}
          >
            {node.children?.map((child, idx) => renderNode(child, `${key}-g${idx}`))}
          </div>
        );
      }

      case "split": {
        const ratio = Math.min(0.85, Math.max(0.15, node.ratio ?? 0.5));
        const left = node.children?.[0];
        const right = node.children?.[1];
        return (
          <div
            key={key}
            style={{
              display: "grid",
              gridTemplateColumns: `${Math.round(ratio * 100)}% ${Math.round((1 - ratio) * 100)}%`,
              gap: `${node.gap ?? density.gap}px`,
              ...styleCss,
            }}
          >
            <div>{left ? renderNode(left, `${key}-l`) : null}</div>
            <div>{right ? renderNode(right, `${key}-r`) : null}</div>
          </div>
        );
      }

      case "card":
        return <DeclarativeCardNode key={key} node={node} ctx={ctx} renderNode={renderNode} />;

      case "tabs":
        return <DeclarativeTabsNode key={key} node={node} ctx={ctx} renderNode={renderNode} />;

      case "divider":
        return (
          <hr
            key={key}
            className="my-1 border-0 border-t"
            style={{ borderColor: palette.border, ...styleCss }}
          />
        );

      case "spacer":
        return (
          <div
            key={key}
            style={{
              height: `${node.height ?? node.gap ?? density.gap}px`,
              flexShrink: 0,
              ...styleCss,
            }}
          />
        );

      case "text": {
        const weightMap = { regular: 400, medium: 500, semibold: 600, bold: 700 };
        const sizeMap: Record<string, number> = {
          heading: density.fontSize + 4,
          title: density.fontSize + 2,
          caption: Math.max(10, density.fontSize - 2),
          mono: density.fontSize - 1,
        };
        const resolvedColor =
          resolveSemanticToken(node.color, palette) ??
          (node.tone ? toneColor(node.tone, palette) : palette.text);
        return (
          <div
            key={key}
            style={{
              color: resolvedColor,
              fontWeight: node.weight ? weightMap[node.weight] : undefined,
              fontSize: node.variant && sizeMap[node.variant] ? `${sizeMap[node.variant]}px` : undefined,
              fontFamily: node.variant === "mono" ? "monospace" : undefined,
              ...styleCss,
            }}
          >
            {node.text ?? node.content ?? ""}
          </div>
        );
      }

      case "stat": {
        const deltaTone =
          node.trend === "up"
            ? palette.success
            : node.trend === "down"
              ? palette.danger
              : palette.muted;
        return (
          <div
            key={key}
            className="rounded border p-2.5"
            style={{
              backgroundColor: palette.elevated,
              borderColor: palette.border,
              borderRadius: typeof radius === "number" ? `${radius}px` : radius,
              ...styleCss,
            }}
          >
            <div className="text-[11px] font-medium" style={{ color: palette.muted }}>
              {node.label ?? node.title ?? ""}
            </div>
            <div className="mt-0.5 flex items-baseline gap-2">
              <span className="text-lg font-semibold" style={{ color: palette.text }}>
                {String(node.value ?? "—")}
              </span>
              {node.delta && (
                <span className="inline-flex items-center gap-0.5 text-xs" style={{ color: deltaTone }}>
                  {node.trend === "up" && <TrendingUpIcon className="h-3 w-3" />}
                  {node.trend === "down" && <TrendingDownIcon className="h-3 w-3" />}
                  {node.delta}
                </span>
              )}
            </div>
          </div>
        );
      }

      case "badge": {
        const fg = toneColor(node.tone, palette);
        return (
          <span
            key={key}
            className="inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium"
            style={{
              borderColor: fg,
              color: fg,
              backgroundColor: palette.elevated,
              ...styleCss,
            }}
          >
            {node.label ?? node.text ?? String(node.value ?? "")}
          </span>
        );
      }

      case "progress": {
        const max = Math.max(1, node.max ?? 100);
        const val = typeof node.value === "number" ? node.value : Number(node.value ?? 0);
        const pct = Math.max(0, Math.min(100, Math.round((val / max) * 100)));
        return (
          <div key={key} className="flex flex-col gap-1" style={styleCss}>
            {(node.label || node.text) && (
              <div className="flex justify-between text-xs">
                <span style={{ color: palette.text }}>{node.label ?? node.text}</span>
                <span className="font-mono" style={{ color: palette.muted }}>
                  {pct}%
                </span>
              </div>
            )}
            <div
              className="h-2 w-full overflow-hidden rounded-full"
              style={{ backgroundColor: palette.elevated }}
            >
              <div
                className="h-full rounded-full transition-all"
                style={{
                  width: `${pct}%`,
                  backgroundColor: node.tone ? toneColor(node.tone, palette) : palette.accent,
                }}
              />
            </div>
          </div>
        );
      }

      case "list":
        return <DeclarativeListNode key={key} node={node} ctx={ctx} />;

      case "table":
        return <DeclarativeTableNode key={key} node={node} ctx={ctx} />;

      case "kv":
        return (
          <dl key={key} className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs" style={styleCss}>
            {(node.entries ?? []).map((entry, idx) => (
              <div key={`${entry.key}-${idx}`} className="contents">
                <dt className="font-medium" style={{ color: palette.muted }}>
                  {entry.key}
                </dt>
                <dd
                  className="truncate text-right font-mono"
                  style={{ color: entry.tone ? toneColor(entry.tone, palette) : palette.text }}
                >
                  {entry.value}
                </dd>
              </div>
            ))}
          </dl>
        );

      case "code":
        return <DeclarativeCodeNode key={key} node={node} ctx={ctx} />;

      case "markdown": {
        const lines = (node.content ?? node.text ?? "").split("\n");
        return (
          <div key={key} className="space-y-1 text-xs leading-relaxed" style={{ color: palette.text, ...styleCss }}>
            {lines.map((line, i) => {
              if (line.startsWith("### ")) {
                return (
                  <h4 key={i} className="font-semibold">
                    {line.slice(4)}
                  </h4>
                );
              }
              if (line.startsWith("## ")) {
                return (
                  <h3 key={i} className="text-sm font-semibold">
                    {line.slice(3)}
                  </h3>
                );
              }
              if (line.startsWith("# ")) {
                return (
                  <h2 key={i} className="text-base font-bold">
                    {line.slice(2)}
                  </h2>
                );
              }
              if (line.startsWith("- ") || line.startsWith("* ")) {
                return (
                  <div key={i} className="pl-3">
                    • {line.slice(2)}
                  </div>
                );
              }
              return line.trim() === "" ? <div key={i} className="h-1" /> : <p key={i}>{line}</p>;
            })}
          </div>
        );
      }

      case "diff": {
        const lines = (node.patch ?? node.content ?? "").split("\n");
        return (
          <pre
            key={key}
            className="overflow-x-auto rounded border p-2 font-mono text-[11px] leading-relaxed"
            style={{
              backgroundColor: palette.elevated,
              borderColor: palette.border,
              color: palette.text,
              ...styleCss,
            }}
          >
            {lines.map((line, idx) => {
              const bg = line.startsWith("+")
                ? palette.diffAdd
                : line.startsWith("-")
                  ? palette.diffDel
                  : undefined;
              const fg = line.startsWith("@@") ? palette.accent : palette.text;
              return (
                <div key={idx} className="px-1" style={{ backgroundColor: bg, color: fg }}>
                  {line || " "}
                </div>
              );
            })}
          </pre>
        );
      }

      case "chart":
        return (
          <div key={key} style={styleCss}>
            <DeclarativeChart
              {...(node.chartKind !== undefined ? { chartKind: node.chartKind } : {})}
              series={node.series ?? []}
              {...(node.height !== undefined ? { height: node.height } : {})}
              palette={palette}
            />
          </div>
        );

      case "empty":
        return (
          <div
            key={key}
            className="flex flex-col items-center justify-center rounded border border-dashed px-4 py-6 text-center"
            style={{ borderColor: palette.border, ...styleCss }}
          >
            {node.title && (
              <div className="text-xs font-medium" style={{ color: palette.text }}>
                {node.title}
              </div>
            )}
            {(node.description ?? node.emptyText) && (
              <div className="mt-1 text-xs" style={{ color: palette.muted }}>
                {node.description ?? node.emptyText}
              </div>
            )}
          </div>
        );

      case "button": {
        const isPrimary = node.variant === "primary" || node.tone === "accent";
        const isDanger = node.variant === "danger" || node.tone === "danger";
        const bg = isDanger
          ? palette.danger
          : isPrimary
            ? palette.accent
            : palette.elevated;
        const fg = isDanger || isPrimary ? palette.accentFg : palette.text;
        return (
          <button
            key={key}
            type="button"
            disabled={node.disabled}
            onClick={() => {
              if (node.action) ctx.fireAction(node.action, node.payload);
            }}
            className="inline-flex items-center justify-center gap-1.5 rounded border px-3 py-1.5 text-xs font-medium transition-opacity hover:opacity-90 disabled:opacity-50"
            style={{
              backgroundColor: bg,
              color: fg,
              borderColor: isPrimary || isDanger ? bg : palette.border,
              borderRadius: typeof radius === "number" ? `${radius}px` : radius,
              ...styleCss,
            }}
          >
            {node.label ?? node.text ?? "Action"}
          </button>
        );
      }

      case "actions":
        return (
          <div
            key={key}
            className="flex flex-wrap items-center"
            style={{ gap: `${node.gap ?? 8}px`, justifyContent: justifyToFlex(node.justify), ...styleCss }}
          >
            {node.children?.map((child, idx) => renderNode(child, `${key}-a${idx}`))}
          </div>
        );

      case "input": {
        const fieldName = node.name ?? key;
        const current = String(formValues[fieldName] ?? node.value ?? "");
        return (
          <label key={key} className="flex flex-col gap-1 text-xs" style={styleCss}>
            {node.label && <span style={{ color: palette.muted }}>{node.label}</span>}
            {node.multiline ? (
              <textarea
                name={fieldName}
                value={current}
                disabled={node.disabled}
                placeholder={node.placeholder}
                rows={3}
                onChange={(e) => ctx.setFieldValue(fieldName, e.target.value)}
                className="rounded border px-2 py-1.5 text-xs outline-none"
                style={{
                  backgroundColor: palette.elevated,
                  borderColor: palette.border,
                  color: palette.text,
                }}
              />
            ) : (
              <input
                type="text"
                name={fieldName}
                value={current}
                disabled={node.disabled}
                placeholder={node.placeholder}
                onChange={(e) => ctx.setFieldValue(fieldName, e.target.value)}
                className="rounded border px-2 py-1.5 text-xs outline-none"
                style={{
                  backgroundColor: palette.elevated,
                  borderColor: palette.border,
                  color: palette.text,
                }}
              />
            )}
          </label>
        );
      }

      case "select": {
        const fieldName = node.name ?? key;
        const current = String(formValues[fieldName] ?? node.value ?? node.options?.[0]?.value ?? "");
        return (
          <label key={key} className="flex flex-col gap-1 text-xs" style={styleCss}>
            {node.label && <span style={{ color: palette.muted }}>{node.label}</span>}
            <select
              name={fieldName}
              value={current}
              disabled={node.disabled}
              onChange={(e) => ctx.setFieldValue(fieldName, e.target.value)}
              className="rounded border px-2 py-1.5 text-xs outline-none"
              style={{
                backgroundColor: palette.elevated,
                borderColor: palette.border,
                color: palette.text,
              }}
            >
              {(node.options ?? []).map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
        );
      }

      case "toggle": {
        const fieldName = node.name ?? key;
        const checked = Boolean(formValues[fieldName] ?? node.checked ?? node.value ?? false);
        return (
          <label
            key={key}
            className="flex cursor-pointer items-center justify-between gap-2 text-xs"
            style={styleCss}
          >
            <span style={{ color: palette.text }}>{node.label ?? node.text ?? fieldName}</span>
            <input
              type="checkbox"
              name={fieldName}
              checked={checked}
              disabled={node.disabled}
              onChange={(e) => ctx.setFieldValue(fieldName, e.target.checked)}
              className="h-4 w-4 accent-current"
              style={{ color: palette.accent }}
            />
          </label>
        );
      }

      case "form":
        return (
          <form
            key={key}
            onSubmit={(e) => {
              e.preventDefault();
              if (node.submitAction) ctx.fireAction(node.submitAction, node.payload);
            }}
            className="flex flex-col"
            style={{ gap: `${node.gap ?? density.gap}px`, ...styleCss }}
          >
            {node.fields?.map((field, idx) => renderNode(field, `${key}-f${idx}`))}
            {node.children?.map((child, idx) => renderNode(child, `${key}-fc${idx}`))}
            {node.submitAction && (
              <div className="pt-1">
                <button
                  type="submit"
                  className="rounded px-3 py-1.5 text-xs font-medium"
                  style={{ backgroundColor: palette.accent, color: palette.accentFg }}
                >
                  {node.submitLabel ?? "Submit"}
                </button>
              </div>
            )}
          </form>
        );

      default:
        return (
          <div key={key} className="text-xs" style={{ color: palette.muted }}>
            Unsupported component: {kind}
          </div>
        );
    }
  };

  return (
    <div
      className={`flex flex-col ${className}`}
      style={{
        backgroundColor: palette.screen,
        color: palette.text,
        fontSize: `${density.fontSize}px`,
        padding: `${density.pad}px`,
        gap: `${density.gap}px`,
        borderRadius: typeof radius === "number" ? `${radius}px` : radius,
      }}
    >
      {(document.title || document.subtitle) && (
        <div className="border-b pb-2" style={{ borderColor: palette.border }}>
          {document.title && (
            <div className="text-sm font-semibold" style={{ color: palette.text }}>
              {document.title}
            </div>
          )}
          {document.subtitle && (
            <div className="text-xs" style={{ color: palette.muted }}>
              {document.subtitle}
            </div>
          )}
        </div>
      )}

      {validation && validation.diagnostics.length > 0 && (
        <div
          className="rounded border p-2 text-[11px]"
          style={{ borderColor: palette.warning, color: palette.warning }}
        >
          {validation.diagnostics.map((d, i) => (
            <div key={i}>
              [{d.severity}] {d.path}: {d.message}
            </div>
          ))}
        </div>
      )}

      {document.body
        ? renderNode(document.body, "root-body")
        : document.children?.map((child, idx) => renderNode(child, `root-${idx}`))}
    </div>
  );
}
