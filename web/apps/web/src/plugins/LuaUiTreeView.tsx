import { type FormEvent, useState } from "react";

export interface LuaUiNode {
  readonly kind: string;
  readonly id: string;
  readonly text: string;
  readonly label: string;
  readonly value: string;
  readonly tone: string;
  readonly lang: string;
  readonly action_id: string;
  readonly action_payload: string;
  readonly checked: boolean;
  readonly progress: number;
  readonly headers: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
  readonly children: ReadonlyArray<LuaUiNode>;
}

export interface LuaUiTree {
  readonly version: number;
  readonly ext_id: string;
  readonly surface: string;
  readonly title: string;
  readonly nodes: ReadonlyArray<LuaUiNode>;
}

const MAX_DEPTH = 12;
const MAX_NODES = 256;

export interface LuaUiTreeViewProps {
  readonly tree: LuaUiTree;
  readonly onAction?: ((actionId: string, payloadJson: string) => void) | undefined;
  readonly disabled?: boolean | undefined;
}

function toneClass(tone: string): string {
  switch (tone) {
    case "accent":
      return "bg-blue-500/15 text-blue-300 border-blue-500/30";
    case "success":
      return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
    case "warning":
      return "bg-amber-500/15 text-amber-300 border-amber-500/30";
    case "danger":
      return "bg-rose-500/15 text-rose-300 border-rose-500/30";
    case "muted":
      return "bg-white/5 text-neutral-400 border-white/10";
    default:
      return "bg-white/10 text-neutral-200 border-white/15";
  }
}

interface RenderBudget {
  remaining: number;
}

interface NodeProps {
  readonly node: LuaUiNode;
  readonly depth: number;
  readonly budget: RenderBudget;
  readonly disabled: boolean;
  readonly onAction?: ((actionId: string, payloadJson: string) => void) | undefined;
}

function LuaInputNode({
  node,
  disabled,
  onAction,
}: {
  readonly node: LuaUiNode;
  readonly disabled: boolean;
  readonly onAction?: ((actionId: string, payloadJson: string) => void) | undefined;
}) {
  const [draft, setDraft] = useState(node.value);
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!disabled && node.action_id && onAction) {
      onAction(node.action_id, JSON.stringify({ id: node.id, value: draft }));
    }
  };
  return (
    <form onSubmit={handleSubmit} className="flex items-center gap-2">
      {node.label ? (
        <label className="text-xs text-neutral-400 shrink-0">{node.label}</label>
      ) : null}
      <input
        type="text"
        value={draft}
        disabled={disabled}
        placeholder={node.text}
        onChange={(e) => setDraft(e.target.value)}
        className="flex-1 min-w-0 rounded-md border border-white/15 bg-black/30 px-2.5 py-1 text-xs text-neutral-100 placeholder:text-neutral-500 focus:outline-none focus:border-blue-400"
      />
      {node.action_id ? (
        <button
          type="submit"
          disabled={disabled}
          className="rounded-md bg-blue-500/20 border border-blue-500/40 px-2.5 py-1 text-xs font-medium text-blue-200 hover:bg-blue-500/30 disabled:opacity-50"
        >
          Send
        </button>
      ) : null}
    </form>
  );
}

function LuaUiNodeView({ node, depth, budget, disabled, onAction }: NodeProps) {
  if (depth > MAX_DEPTH || budget.remaining <= 0) {
    return null;
  }
  budget.remaining -= 1;

  const fire = (payload?: string) => {
    if (!disabled && node.action_id && onAction) {
      onAction(node.action_id, payload ?? (node.action_payload || "{}"));
    }
  };

  const renderChildren = () =>
    node.children.map((child, idx) => (
      <LuaUiNodeView
        key={child.id || `${child.kind}-${idx}`}
        node={child}
        depth={depth + 1}
        budget={budget}
        disabled={disabled}
        onAction={onAction}
      />
    ));

  switch (node.kind) {
    case "col":
      return <div className="flex flex-col gap-2">{renderChildren()}</div>;
    case "row":
      return <div className="flex flex-row flex-wrap items-center gap-2">{renderChildren()}</div>;
    case "text":
      return (
        <p className={`text-xs leading-relaxed ${node.tone === "muted" ? "text-neutral-400" : "text-neutral-100"}`}>
          {node.text}
        </p>
      );
    case "markdown":
      return (
        <div className="text-xs leading-relaxed text-neutral-200 whitespace-pre-wrap">
          {node.text}
        </div>
      );
    case "code":
      return (
        <pre className="rounded-md border border-white/10 bg-black/40 p-2 text-[11px] font-mono text-neutral-200 overflow-x-auto">
          <code data-lang={node.lang || undefined}>{node.text}</code>
        </pre>
      );
    case "badge":
      return (
        <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${toneClass(node.tone)}`}>
          {node.text || node.label}
        </span>
      );
    case "button":
    case "action":
      return (
        <button
          type="button"
          disabled={disabled || !node.action_id}
          onClick={() => fire()}
          className={`inline-flex items-center justify-center rounded-md border px-2.5 py-1 text-xs font-medium transition-colors hover:brightness-110 disabled:opacity-50 ${toneClass(node.tone || "accent")}`}
        >
          {node.label || node.text}
        </button>
      );
    case "input":
      return <LuaInputNode node={node} disabled={disabled} onAction={onAction} />;
    case "toggle":
      return (
        <label className="inline-flex items-center gap-2 text-xs text-neutral-200 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={node.checked}
            disabled={disabled || !node.action_id}
            onChange={(e) =>
              fire(JSON.stringify({ id: node.id, checked: e.target.checked }))
            }
            className="h-3.5 w-3.5 accent-blue-500"
          />
          <span>{node.label || node.text}</span>
        </label>
      );
    case "list":
      return <ul className="flex flex-col gap-1.5 list-none p-0 m-0">{renderChildren()}</ul>;
    case "card":
      return (
        <section className="rounded-lg border border-white/10 bg-white/[0.03] p-3 flex flex-col gap-2">
          {node.label || node.text ? (
            <h4 className="text-xs font-semibold text-neutral-100">{node.label || node.text}</h4>
          ) : null}
          {renderChildren()}
        </section>
      );
    case "progress": {
      const pct = Math.max(0, Math.min(100, Math.round(node.progress * 100)));
      return (
        <div className="flex flex-col gap-1">
          {node.label ? <span className="text-[11px] text-neutral-400">{node.label}</span> : null}
          <div className="h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
            <div
              className="h-full rounded-full bg-blue-400 transition-[width] duration-200"
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
      );
    }
    case "table":
      return (
        <div className="overflow-x-auto rounded-md border border-white/10">
          <table className="w-full text-left text-xs border-collapse">
            {node.headers.length > 0 ? (
              <thead className="bg-white/5 text-neutral-300">
                <tr>
                  {node.headers.map((h, i) => (
                    <th key={i} className="px-2 py-1 font-medium border-b border-white/10">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
            ) : null}
            <tbody>
              {node.rows.map((row, ri) => (
                <tr key={ri} className="border-b border-white/5 last:border-b-0">
                  {row.map((cell, ci) => (
                    <td key={ci} className="px-2 py-1 text-neutral-200">
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "divider":
      return <hr className="border-t border-white/10 my-1" />;
    default:
      return null;
  }
}

/**
 * Renders a validated Option C declarative `LuaUiTree` (15 primitives) identically on Web
 * to how Falq Android renders it in Jetpack Compose.
 */
export function LuaUiTreeView({ tree, onAction, disabled = false }: LuaUiTreeViewProps) {
  const budget: RenderBudget = { remaining: MAX_NODES };
  return (
    <div
      data-falq-lua-ui={tree.ext_id}
      data-falq-lua-surface={tree.surface}
      className="flex flex-col gap-2"
    >
      {tree.title ? (
        <div className="text-xs font-semibold text-neutral-100">{tree.title}</div>
      ) : null}
      {tree.nodes.map((node, idx) => (
        <LuaUiNodeView
          key={node.id || `${node.kind}-${idx}`}
          node={node}
          depth={0}
          budget={budget}
          disabled={disabled}
          onAction={onAction}
        />
      ))}
    </div>
  );
}
