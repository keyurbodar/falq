import {
  applyDeclarativeFormField,
  collectInitialFormValues,
  type DeclarativeComponentKind,
  declarativeDensityScale,
  type DeclarativeNode,
  type DeclarativePanelActionResult,
  type DeclarativePanelDocument,
  type DeclarativePanelThemeOverrides,
  type DeclarativeSelectOption,
  type DeclarativeStyle,
  type DeclarativeTabItem,
  type DeclarativeTableColumn,
  type DeclarativeThemePalette,
  declarativeToneColors,
  dispatchDeclarativePanelAction as dispatchActionKernel,
  type DispatchDeclarativePanelActionParams,
  isDeclarativePanelDocument,
  mapDeclarativeAlign,
  mapDeclarativeJustify,
  parseDeclarativeRadius,
  resolveDeclarativeNodeStyle,
  resolveSemanticToken,
  themeToDeclarativePalette,
  validateDeclarativePanel,
} from "@falq/client-runtime/plugins";
import { useCallback, useMemo, useState } from "react";
import { ScrollView, Text, TextInput, View } from "nitro-ui-renderer";

import { platformFetch } from "../platform/globals.ts";
import { Pressable } from "../ui/Pressable.tsx";
import { useTheme } from "../ui/theme.ts";
import { type MobileServerConnection, mobileExtensionHost } from "./mobileExtensions.ts";

export {
  applyDeclarativeFormField,
  collectInitialFormValues,
  type DeclarativePanelActionResult,
  type DeclarativeThemeSource,
  type DispatchDeclarativePanelActionParams,
  isDeclarativePanelDocument,
  resolveDeclarativeNodeStyle,
  themeToDeclarativePalette,
} from "@falq/client-runtime/plugins";

export function dispatchDeclarativePanelAction(
  params: DispatchDeclarativePanelActionParams,
): Promise<DeclarativePanelActionResult> {
  return dispatchActionKernel(params, platformFetch);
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

interface RenderCtx {
  readonly palette: DeclarativeThemePalette;
  readonly radius: number;
  readonly scale: number;
  readonly formValues: FormState;
  readonly setField: (name: string, value: string | boolean) => void;
  readonly fireAction: (action: string, payload?: Record<string, unknown>) => void;
  readonly disabled: boolean;
  readonly budget: { remaining: number };
}

function TabsNode({ node, ctx, depth }: { readonly node: DeclarativeNode; readonly ctx: RenderCtx; readonly depth: number }) {
  const items = (Array.isArray(node.items) ? node.items : []).filter(
    (item): item is DeclarativeTabItem => typeof item === "object" && item !== null && "id" in item && "content" in item,
  );
  const [active, setActive] = useState(node.activeTab ?? items[0]?.id ?? "");
  const current = items.find((item) => item.id === active) ?? items[0];
  return (
    <View layout={{ flexDirection: "column", gap: 8 * ctx.scale }}>
      <ScrollView layout={{ flexDirection: "row" }}>
        <View layout={{ flexDirection: "row", gap: 6 }}>
          {items.map((item) => {
            const on = item.id === current?.id;
            return (
              <Pressable
                key={item.id}
                onPress={() => setActive(item.id)}
                layout={{ paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1 }}
                style={{
                  background: on ? ctx.palette.accent : ctx.palette.elevated,
                  borderColor: on ? ctx.palette.accent : ctx.palette.border,
                  cornerRadius: ctx.radius,
                }}
              >
                <Text fontSize={12} fontWeight="semibold" color={on ? ctx.palette.accentFg : ctx.palette.text}>
                  {item.badge ? `${item.label} (${item.badge})` : item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </ScrollView>
      {current ? renderNode(current.content, ctx, depth + 1, `tab-${current.id}`) : null}
    </View>
  );
}

function CardNode({ node, ctx, depth }: { readonly node: DeclarativeNode; readonly ctx: RenderCtx; readonly depth: number }) {
  const [collapsed, setCollapsed] = useState(Boolean(node.defaultCollapsed));
  const st = resolveDeclarativeNodeStyle(node.style, ctx.palette, ctx.radius);
  return (
    <View
      layout={{ flexDirection: "column", gap: (st.gap ?? 8) * ctx.scale, padding: (st.padding ?? 12) * ctx.scale, borderWidth: 1 }}
      style={{ background: st.bg ?? ctx.palette.surface, borderColor: st.border ?? ctx.palette.border, cornerRadius: st.radius }}
    >
      {node.title || node.subtitle ? (
        <Pressable
          disabled={!node.collapsible}
          onPress={() => node.collapsible && setCollapsed((c) => !c)}
          layout={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}
        >
          <View layout={{ flex: 1, gap: 2 }}>
            {node.title ? <Text fontSize={14} fontWeight="semibold" color={st.fg ?? ctx.palette.text}>{node.title}</Text> : null}
            {node.subtitle ? <Text fontSize={12} color={ctx.palette.muted}>{node.subtitle}</Text> : null}
          </View>
          {node.collapsible ? <Text fontSize={11} color={ctx.palette.muted}>{collapsed ? "▸" : "▾"}</Text> : null}
        </Pressable>
      ) : null}
      {!collapsed && Array.isArray(node.children)
        ? node.children.map((c, i) => renderNode(c, ctx, depth + 1, `c-${i}`))
        : null}
      {!collapsed && node.footer ? renderNode(node.footer, ctx, depth + 1, "footer") : null}
    </View>
  );
}

function TableNode({ node, ctx }: { readonly node: DeclarativeNode; readonly ctx: RenderCtx }) {
  const [query, setQuery] = useState("");
  const cols: DeclarativeTableColumn[] = Array.isArray(node.columns) ? node.columns : [];
  const rows = Array.isArray(node.rows) ? node.rows : [];
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => JSON.stringify(r).toLowerCase().includes(q));
  }, [query, rows]);
  return (
    <View layout={{ flexDirection: "column", gap: 6 }}>
      {node.searchable ? (
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Filter..."
          layout={{ padding: 8, borderWidth: 1 }}
          style={{ background: ctx.palette.elevated, borderColor: ctx.palette.border, cornerRadius: 8 }}
        />
      ) : null}
      {filtered.length === 0 ? (
        <Text fontSize={12} color={ctx.palette.muted}>{node.emptyText ?? "No rows"}</Text>
      ) : (
        <ScrollView layout={{ flexDirection: "row" }}>
          <View layout={{ flexDirection: "column", gap: 4 }}>
            {cols.length > 0 ? (
              <View layout={{ flexDirection: "row", gap: 10, paddingVertical: 4 }}>
                {cols.map((c) => (
                  <Text key={c.key} fontSize={11} fontWeight="bold" color={ctx.palette.muted} layout={{ minWidth: c.width ?? 84 }}>
                    {c.label}
                  </Text>
                ))}
              </View>
            ) : null}
            {filtered.slice(0, 60).map((row, idx) => (
              <View key={idx} layout={{ flexDirection: "row", gap: 10, paddingVertical: 4, borderTopWidth: 1 }} style={{ borderColor: ctx.palette.border }}>
                {(cols.length > 0 ? cols.map((c) => c.key) : Object.keys(row)).map((k) => (
                  <Text key={k} fontSize={12} color={ctx.palette.text} layout={{ minWidth: 84 }}>
                    {String(row[k] ?? "")}
                  </Text>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      )}
    </View>
  );
}

function renderNode(node: DeclarativeNode, ctx: RenderCtx, depth: number, key: string): React.ReactNode {
  if (depth > 16 || ctx.budget.remaining <= 0) return null;
  ctx.budget.remaining -= 1;
  const kind = String(node.type ?? node.kind ?? "text").trim().toLowerCase() as DeclarativeComponentKind;
  const st = resolveDeclarativeNodeStyle(node.style, ctx.palette, ctx.radius);
  const children = Array.isArray(node.children) ? node.children : [];

  switch (kind) {
    case "stack":
    case "actions":
      return (
        <View
          key={key}
          layout={{
            flexDirection: kind === "actions" ? "row" : (node.direction ?? "column"),
            flexWrap: node.wrap || kind === "actions" ? "wrap" : undefined,
            gap: (node.gap ?? st.gap ?? 8) * ctx.scale,
            padding: node.padding ?? st.padding,
            alignItems: mapDeclarativeAlign(node.align),
            justifyContent: mapDeclarativeJustify(node.justify),
            flex: st.flex,
          }}
          style={st.bg || st.border ? { background: st.bg, borderColor: st.border, cornerRadius: st.radius } : undefined}
        >
          {children.map((c, i) => renderNode(c, ctx, depth + 1, `${key}-${i}`))}
        </View>
      );
    case "grid":
    case "split":
      return (
        <View key={key} layout={{ flexDirection: "row", flexWrap: "wrap", gap: (node.gap ?? 8) * ctx.scale }}>
          {children.map((c, i) => (
            <View key={`${key}-g-${i}`} layout={{ flex: 1, minWidth: 140 }}>
              {renderNode(c, ctx, depth + 1, `${key}-${i}`)}
            </View>
          ))}
        </View>
      );
    case "card":
      return <CardNode key={key} node={node} ctx={ctx} depth={depth} />;
    case "tabs":
      return <TabsNode key={key} node={node} ctx={ctx} depth={depth} />;
    case "divider":
      return <View key={key} layout={{ height: 1, marginVertical: 4 }} style={{ background: ctx.palette.border }} />;
    case "spacer":
      return <View key={key} layout={{ height: (node.height ?? node.gap ?? 8) * ctx.scale }} />;
    case "text":
    case "markdown": {
      const color = resolveSemanticToken(node.color, ctx.palette) ?? st.fg ?? (node.variant === "muted" ? ctx.palette.muted : ctx.palette.text);
      const size = node.variant === "title" || node.variant === "heading" ? 16 : node.variant === "caption" ? 11 : 13;
      return (
        <Text key={key} fontSize={size} fontWeight={node.weight ?? (size >= 16 ? "semibold" : "regular")} color={color}>
          {String(node.content ?? node.text ?? node.value ?? "")}
        </Text>
      );
    }
    case "stat": {
      const tc = declarativeToneColors(node.tone, ctx.palette);
      return (
        <View key={key} layout={{ padding: 10, gap: 3, borderWidth: 1 }} style={{ background: st.bg ?? ctx.palette.elevated, borderColor: ctx.palette.border, cornerRadius: st.radius }}>
          {node.label ? <Text fontSize={11} color={ctx.palette.muted}>{node.label}</Text> : null}
          <Text fontSize={18} fontWeight="bold" color={tc.fg}>{String(node.value ?? "")}</Text>
          {node.delta ? <Text fontSize={11} color={ctx.palette.muted}>{node.delta}</Text> : null}
        </View>
      );
    }
    case "badge": {
      const tc = declarativeToneColors(node.tone, ctx.palette);
      return (
        <View key={key} layout={{ alignSelf: "flex-start", paddingHorizontal: 8, paddingVertical: 3, borderWidth: 1 }} style={{ background: tc.bg, borderColor: tc.border, cornerRadius: 999 }}>
          <Text fontSize={11} fontWeight="semibold" color={tc.fg}>{String(node.label ?? node.text ?? node.value ?? "")}</Text>
        </View>
      );
    }
    case "progress": {
      const max = typeof node.max === "number" && node.max > 0 ? node.max : 100;
      const pct = Math.max(0, Math.min(100, Math.round(((Number(node.value) || 0) / max) * 100)));
      return (
        <View key={key} layout={{ gap: 4 }}>
          {node.label ? <Text fontSize={12} color={ctx.palette.muted}>{node.label} ({pct}%)</Text> : null}
          <View layout={{ height: 6 }} style={{ background: ctx.palette.elevated, cornerRadius: 999 }}>
            <View layout={{ height: 6, width: `${pct}%` as unknown as number }} style={{ background: ctx.palette.accent, cornerRadius: 999 }} />
          </View>
        </View>
      );
    }
    case "list": {
      const items = Array.isArray(node.items) ? node.items : [];
      return (
        <View key={key} layout={{ flexDirection: "column", gap: 6 }}>
          {items.length === 0 ? (
            <Text fontSize={12} color={ctx.palette.muted}>{node.emptyText ?? "Empty"}</Text>
          ) : (
            items.map((item, idx) => {
              const rec = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : null;
              const label = rec ? String(rec.title ?? rec.label ?? rec.name ?? JSON.stringify(rec)) : String(item);
              const sub = rec && typeof rec.subtitle === "string" ? rec.subtitle : undefined;
              const act = rec && typeof rec.action === "string" ? rec.action : node.action;
              return (
                <Pressable
                  key={`${key}-li-${idx}`}
                  disabled={!act || ctx.disabled}
                  onPress={() => act && ctx.fireAction(act, rec ? { item: rec } : { item })}
                  layout={{ padding: 10, borderWidth: 1, gap: 2 }}
                  style={{ background: ctx.palette.elevated, borderColor: ctx.palette.border, cornerRadius: 8 }}
                >
                  <Text fontSize={13} fontWeight="medium" color={ctx.palette.text}>{label}</Text>
                  {sub ? <Text fontSize={11} color={ctx.palette.muted}>{sub}</Text> : null}
                </Pressable>
              );
            })
          )}
        </View>
      );
    }
    case "table":
      return <TableNode key={key} node={node} ctx={ctx} />;
    case "kv": {
      const entries = Array.isArray(node.entries) ? node.entries : [];
      return (
        <View key={key} layout={{ flexDirection: "column", gap: 6 }}>
          {entries.map((entry, idx) => (
            <View key={`${key}-kv-${idx}`} layout={{ flexDirection: "row", justifyContent: "space-between", gap: 10 }}>
              <Text fontSize={12} color={ctx.palette.muted}>{entry.key}</Text>
              <Text fontSize={12} fontWeight="medium" color={declarativeToneColors(entry.tone, ctx.palette).fg}>{entry.value}</Text>
            </View>
          ))}
        </View>
      );
    }
    case "code":
    case "diff": {
      const raw = String(node.patch ?? node.content ?? node.text ?? node.value ?? "");
      return (
        <View key={key} layout={{ padding: 10, borderWidth: 1 }} style={{ background: ctx.palette.screen, borderColor: ctx.palette.border, cornerRadius: 8 }}>
          <Text fontSize={11} color={ctx.palette.text}>{raw}</Text>
        </View>
      );
    }
    case "chart": {
      const series = Array.isArray(node.series) ? node.series : [];
      const peak = Math.max(1, ...series.map((s) => Math.abs(s.value)));
      return (
        <View key={key} layout={{ flexDirection: "column", gap: 6 }}>
          {series.map((s, idx) => (
            <View key={`${key}-ch-${idx}`} layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text fontSize={11} color={ctx.palette.muted} layout={{ width: 72 }}>{s.label}</Text>
              <View layout={{ flex: 1, height: 10 }} style={{ background: ctx.palette.elevated, cornerRadius: 999 }}>
                <View
                  layout={{ height: 10, width: `${Math.round((Math.abs(s.value) / peak) * 100)}%` as unknown as number }}
                  style={{ background: resolveSemanticToken(s.color, ctx.palette) ?? ctx.palette.accent, cornerRadius: 999 }}
                />
              </View>
              <Text fontSize={11} color={ctx.palette.text}>{String(s.value)}</Text>
            </View>
          ))}
        </View>
      );
    }
    case "empty":
      return (
        <View key={key} layout={{ padding: 16, alignItems: "center", gap: 4 }}>
          <Text fontSize={14} fontWeight="semibold" color={ctx.palette.text}>{node.title ?? "Nothing here"}</Text>
          {node.description ? <Text fontSize={12} color={ctx.palette.muted}>{node.description}</Text> : null}
        </View>
      );
    case "button": {
      const tc = declarativeToneColors(node.tone ?? (node.variant === "primary" ? "accent" : undefined), ctx.palette);
      return (
        <Pressable
          key={key}
          disabled={ctx.disabled || node.disabled}
          onPress={() => node.action && ctx.fireAction(node.action, node.payload)}
          layout={{ paddingHorizontal: 12, paddingVertical: 8, minHeight: 44, justifyContent: "center", alignItems: "center", borderWidth: 1 }}
          style={{ background: tc.bg, borderColor: tc.border, cornerRadius: st.radius }}
        >
          <Text fontSize={13} fontWeight="semibold" color={tc.fg}>{node.label ?? "Action"}</Text>
        </Pressable>
      );
    }
    case "input": {
      const fname = node.name?.trim() ?? key;
      const val = String(ctx.formValues[fname] ?? node.value ?? "");
      return (
        <View key={key} layout={{ gap: 4 }}>
          {node.label ? <Text fontSize={12} color={ctx.palette.muted}>{node.label}</Text> : null}
          <TextInput
            value={val}
            onChangeText={(next) => ctx.setField(fname, next)}
            placeholder={node.placeholder ?? ""}
            multiline={node.multiline}
            layout={{ padding: 8, minHeight: 44, borderWidth: 1 }}
            style={{ background: ctx.palette.elevated, borderColor: ctx.palette.border, cornerRadius: 8 }}
          />
        </View>
      );
    }
    case "select": {
      const fname = node.name?.trim() ?? key;
      const current = String(ctx.formValues[fname] ?? node.value ?? "");
      const opts: DeclarativeSelectOption[] = Array.isArray(node.options) ? node.options : [];
      return (
        <View key={key} layout={{ gap: 4 }}>
          {node.label ? <Text fontSize={12} color={ctx.palette.muted}>{node.label}</Text> : null}
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {opts.map((opt) => {
              const on = opt.value === current;
              return (
                <Pressable
                  key={opt.value}
                  onPress={() => ctx.setField(fname, opt.value)}
                  layout={{ paddingHorizontal: 10, paddingVertical: 6, minHeight: 44, justifyContent: "center", borderWidth: 1 }}
                  style={{ background: on ? ctx.palette.accent : ctx.palette.elevated, borderColor: on ? ctx.palette.accent : ctx.palette.border, cornerRadius: 8 }}
                >
                  <Text fontSize={12} color={on ? ctx.palette.accentFg : ctx.palette.text}>{opt.label}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      );
    }
    case "toggle": {
      const fname = node.name?.trim() ?? key;
      const on = Boolean(ctx.formValues[fname] ?? node.checked ?? node.value ?? false);
      return (
        <Pressable
          key={key}
          disabled={ctx.disabled || node.disabled}
          onPress={() => ctx.setField(fname, !on)}
          layout={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", padding: 10, minHeight: 44, borderWidth: 1 }}
          style={{ background: ctx.palette.elevated, borderColor: on ? ctx.palette.accent : ctx.palette.border, cornerRadius: 8 }}
        >
          <Text fontSize={13} color={ctx.palette.text}>{node.label ?? fname}</Text>
          <Text fontSize={12} fontWeight="bold" color={on ? ctx.palette.accent : ctx.palette.muted}>{on ? "ON" : "OFF"}</Text>
        </Pressable>
      );
    }
    case "form": {
      const fields = [...(Array.isArray(node.fields) ? node.fields : []), ...children];
      return (
        <View key={key} layout={{ flexDirection: "column", gap: 10 }}>
          {fields.map((f, i) => renderNode(f, ctx, depth + 1, `${key}-f-${i}`))}
          {node.submitAction ? (
            <Pressable
              disabled={ctx.disabled}
              onPress={() => ctx.fireAction(node.submitAction!, { ...node.payload, values: ctx.formValues })}
              layout={{ paddingHorizontal: 14, paddingVertical: 10, minHeight: 44, alignItems: "center", justifyContent: "center" }}
              style={{ background: ctx.palette.accent, cornerRadius: st.radius }}
            >
              <Text fontSize={13} fontWeight="semibold" color={ctx.palette.accentFg}>{node.submitLabel ?? "Submit"}</Text>
            </Pressable>
          ) : null}
        </View>
      );
    }
    default:
      return null;
  }
}

export function DeclarativePanelView({
  document,
  extId,
  connection,
  onAction,
  disabled = false,
}: DeclarativePanelViewProps) {
  const theme = useTheme();
  const [liveDoc, setLiveDoc] = useState<DeclarativePanelDocument>(document);
  const activeDoc = liveDoc === document ? document : liveDoc;
  const [formValues, setFormValues] = useState<FormState>(() => collectInitialFormValues(document));
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);

  const report = useMemo(() => validateDeclarativePanel(activeDoc), [activeDoc]);
  const palette = useMemo(() => themeToDeclarativePalette(theme, activeDoc.theme), [theme, activeDoc.theme]);
  const radius = parseDeclarativeRadius(activeDoc.theme?.radius, 12);
  const scale = declarativeDensityScale(activeDoc.theme?.density);

  const setField = useCallback((name: string, value: string | boolean) => {
    setFormValues((prev) => applyDeclarativeFormField(prev, name, value));
  }, []);

  const fireAction = useCallback(
    (action: string, payload?: Record<string, unknown>) => {
      if (busy || disabled) return;
      setBusy(true);
      setBanner(null);
      const run = async () => {
        try {
          if (onAction) {
            const res = await onAction(action, { ...(payload ?? {}), values: formValues });
            if (res && typeof res === "object") {
              if (res.panel) setLiveDoc(res.panel);
              if (res.message) setBanner(res.message);
            }
            return;
          }
          const conn = connection ?? mobileExtensionHost.getLastConnection();
          if (!conn || !extId) return;
          const res = await dispatchDeclarativePanelAction({ connection: conn, extId, action, payload, formValues });
          if (res.panel) setLiveDoc(res.panel);
          if (res.message) setBanner(res.message);
        } finally {
          setBusy(false);
        }
      };
      void run();
    },
    [busy, connection, disabled, extId, formValues, onAction],
  );

  if (!report.ok) {
    return (
      <View layout={{ padding: 12, gap: 4, borderWidth: 1 }} style={{ background: palette.diffDel, borderColor: palette.danger, cornerRadius: radius }}>
        <Text fontSize={13} fontWeight="semibold" color={palette.danger}>Invalid declarative panel</Text>
        <Text fontSize={11} color={palette.text}>{report.diagnostics[0]?.message ?? "Schema error"}</Text>
      </View>
    );
  }

  const ctx: RenderCtx = { palette, radius, scale, formValues, setField, fireAction, disabled: disabled || busy, budget: { remaining: 512 } };
  const roots = activeDoc.body ? [activeDoc.body] : (activeDoc.children ?? []);

  return (
    <View layout={{ flexDirection: "column", gap: 10 * scale }}>
      {activeDoc.title ? (
        <View layout={{ gap: 2 }}>
          <Text fontSize={15} fontWeight="bold" color={palette.text}>{activeDoc.title}</Text>
          {activeDoc.subtitle ? <Text fontSize={12} color={palette.muted}>{activeDoc.subtitle}</Text> : null}
        </View>
      ) : null}
      {banner ? <Text fontSize={12} color={palette.accent}>{banner}</Text> : null}
      {roots.map((node, i) => renderNode(node, ctx, 0, `root-${i}`))}
    </View>
  );
}
