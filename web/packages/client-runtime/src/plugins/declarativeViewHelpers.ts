import type {
  DeclarativeNode,
  DeclarativeTabItem,
  DeclarativeTableColumn,
  DeclarativeThemePalette,
} from "./declarativeUi.ts";
import { resolveSemanticToken } from "./declarativeUi.ts";

export function filterDeclarativeTabItems(node: DeclarativeNode): DeclarativeTabItem[] {
  return (Array.isArray(node.items) ? node.items : []).filter(
    (item): item is DeclarativeTabItem =>
      typeof item === "object" && item !== null && "id" in item && "content" in item,
  );
}

export function filterDeclarativeTableRows(
  rows: readonly Record<string, unknown>[],
  query: string,
): readonly Record<string, unknown>[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((r) => JSON.stringify(r).toLowerCase().includes(q));
}

export function getDeclarativeTableColumns(node: DeclarativeNode): DeclarativeTableColumn[] {
  return Array.isArray(node.columns) ? node.columns : [];
}

export function computeDeclarativeProgressPct(node: DeclarativeNode): number {
  const max = typeof node.max === "number" && node.max > 0 ? node.max : 100;
  return Math.max(0, Math.min(100, Math.round(((Number(node.value) || 0) / max) * 100)));
}

export function normalizeDeclarativeListItem(
  item: unknown,
  fallbackAction: string | undefined,
): {
  readonly label: string;
  readonly sub: string | undefined;
  readonly action: string | undefined;
  readonly payload: Record<string, unknown>;
} {
  const rec = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : null;
  const label = rec ? String(rec.title ?? rec.label ?? rec.name ?? JSON.stringify(rec)) : String(item);
  const sub = rec && typeof rec.subtitle === "string" ? rec.subtitle : undefined;
  const action = rec && typeof rec.action === "string" ? rec.action : fallbackAction;
  return { label, sub, action, payload: rec ? { item: rec } : { item } };
}

export function getDeclarativeChartBars(
  node: DeclarativeNode,
  palette: DeclarativeThemePalette,
): Array<{ readonly label: string; readonly value: number; readonly pct: number; readonly color: string }> {
  const series = Array.isArray(node.series) ? node.series : [];
  const peak = Math.max(1, ...series.map((s) => Math.abs(s.value)));
  return series.map((s) => ({
    label: s.label,
    value: s.value,
    pct: Math.round((Math.abs(s.value) / peak) * 100),
    color: resolveSemanticToken(s.color, palette) ?? palette.accent,
  }));
}

export function getDeclarativeTextMeta(
  node: DeclarativeNode,
  palette: DeclarativeThemePalette,
  styleFg: string | undefined,
): { readonly color: string; readonly size: number; readonly text: string } {
  const color =
    resolveSemanticToken(node.color, palette) ??
    styleFg ??
    (node.variant === "muted" ? palette.muted : palette.text);
  const size =
    node.variant === "title" || node.variant === "heading"
      ? 16
      : node.variant === "caption"
        ? 11
        : 13;
  return { color, size, text: String(node.content ?? node.text ?? node.value ?? "") };
}
