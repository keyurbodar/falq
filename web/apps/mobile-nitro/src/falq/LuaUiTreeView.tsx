import { useState } from "react";
import { ScrollView, Text, TextInput, View } from "nitro-ui-renderer";

import { Pressable } from "../ui/Pressable.tsx";

export interface FalqLuaUiNode {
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
  readonly children: ReadonlyArray<FalqLuaUiNode>;
}

export interface FalqLuaUiTree {
  readonly version: number;
  readonly ext_id: string;
  readonly surface: string;
  readonly title: string;
  readonly nodes: ReadonlyArray<FalqLuaUiNode>;
}

export interface LuaUiTreeViewProps {
  readonly tree: FalqLuaUiTree;
  readonly onAction?: ((actionId: string, payloadJson: string) => void) | undefined;
  readonly disabled?: boolean | undefined;
}

const MAX_DEPTH = 12;
const MAX_NODES = 256;

function toneColor(tone: string): { bg: string; fg: string; border: string } {
  switch (tone) {
    case "accent":
      return { bg: "#1d3557", fg: "#93c5fd", border: "#3b82f6" };
    case "success":
      return { bg: "#064e3b", fg: "#6ee7b7", border: "#10b981" };
    case "warning":
      return { bg: "#451a03", fg: "#fcd34d", border: "#f59e0b" };
    case "danger":
      return { bg: "#4c0519", fg: "#fda4af", border: "#f43f5e" };
    case "muted":
      return { bg: "#18181b", fg: "#a1a1aa", border: "#27272a" };
    default:
      return { bg: "#27272a", fg: "#f4f4f5", border: "#3f3f46" };
  }
}

interface Budget {
  remaining: number;
}

function LuaInputNode({
  node,
  disabled,
  onAction,
}: {
  readonly node: FalqLuaUiNode;
  readonly disabled: boolean;
  readonly onAction?: ((actionId: string, payloadJson: string) => void) | undefined;
}) {
  const [draft, setDraft] = useState(node.value);
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      {node.label ? (
        <Text fontSize={12} color="#a1a1aa">
          {node.label}
        </Text>
      ) : null}
      <TextInput
        defaultValue={node.value}
        placeholder={node.text}
        onTextChanged={(change) => setDraft(change.text)}
        layout={{ flex: 1, height: 36, paddingHorizontal: 10, borderWidth: 1 }}
        style={{
          background: "#18181b",
          cornerRadius: 8,
          borderColor: "#3f3f46",
        }}
      />
      {node.action_id ? (
        <Pressable
          disabled={disabled}
          layout={{ paddingHorizontal: 12, paddingVertical: 8 }}
          style={{ background: "#2563eb", cornerRadius: 8 }}
          onPress={() => {
            if (!disabled && onAction) {
              onAction(node.action_id, JSON.stringify({ id: node.id, value: draft }));
            }
          }}
        >
          <Text fontSize={12} fontWeight="semibold" color="#ffffff">
            Send
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function LuaUiNodeView({
  node,
  depth,
  budget,
  disabled,
  onAction,
}: {
  readonly node: FalqLuaUiNode;
  readonly depth: number;
  readonly budget: Budget;
  readonly disabled: boolean;
  readonly onAction?: ((actionId: string, payloadJson: string) => void) | undefined;
}) {
  if (depth > MAX_DEPTH || budget.remaining <= 0) return null;
  budget.remaining -= 1;

  const fire = (payload?: string) => {
    if (!disabled && node.action_id && onAction) {
      onAction(node.action_id, payload ?? (node.action_payload || "{}"));
    }
  };

  const children = () =>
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

  const colors = toneColor(node.tone);

  switch (node.kind) {
    case "col":
      return <View layout={{ flexDirection: "column", gap: 8 }}>{children()}</View>;
    case "row":
      return (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          {children()}
        </View>
      );
    case "text":
    case "markdown":
      return (
        <Text fontSize={13} color={node.tone === "muted" ? "#a1a1aa" : "#f4f4f5"}>
          {node.text}
        </Text>
      );
    case "code":
      return (
        <ScrollView layout={{ maxHeight: 240 }}>
          <View
            layout={{ padding: 10, borderWidth: 1 }}
            style={{ background: "#09090b", cornerRadius: 8, borderColor: "#27272a" }}
          >
            <Text fontSize={12} color="#e4e4e7">
              {node.text}
            </Text>
          </View>
        </ScrollView>
      );
    case "badge":
      return (
        <View
          layout={{ paddingHorizontal: 8, paddingVertical: 3, alignSelf: "flex-start", borderWidth: 1 }}
          style={{ background: colors.bg, borderColor: colors.border, cornerRadius: 999 }}
        >
          <Text fontSize={11} fontWeight="medium" color={colors.fg}>
            {node.text || node.label}
          </Text>
        </View>
      );
    case "button":
    case "action": {
      const btn = toneColor(node.tone || "accent");
      return (
        <Pressable
          disabled={disabled}
          layout={{
            paddingHorizontal: 12,
            paddingVertical: 8,
            alignSelf: "flex-start",
            borderWidth: 1,
          }}
          style={{ background: btn.bg, borderColor: btn.border, cornerRadius: 8 }}
          onPress={() => fire()}
        >
          <Text fontSize={13} fontWeight="semibold" color={btn.fg}>
            {node.label || node.text}
          </Text>
        </Pressable>
      );
    }
    case "input":
      return <LuaInputNode node={node} disabled={disabled} onAction={onAction} />;
    case "toggle":
      return (
        <Pressable
          disabled={disabled}
          layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}
          onPress={() => fire(JSON.stringify({ id: node.id, checked: !node.checked }))}
        >
          <View
            layout={{
              width: 20,
              height: 20,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1,
            }}
            style={{
              background: node.checked ? "#2563eb" : "#27272a",
              cornerRadius: 5,
              borderColor: node.checked ? "#60a5fa" : "#52525b",
            }}
          >
            <Text fontSize={12} color="#ffffff">
              {node.checked ? "✓" : ""}
            </Text>
          </View>
          <Text fontSize={13} color="#f4f4f5">
            {node.label || node.text}
          </Text>
        </Pressable>
      );
    case "list":
      return <View layout={{ flexDirection: "column", gap: 6 }}>{children()}</View>;
    case "card":
      return (
        <View
          layout={{ flexDirection: "column", gap: 8, padding: 12, borderWidth: 1 }}
          style={{ background: "#141417", borderColor: "#27272a", cornerRadius: 12 }}
        >
          {node.label || node.text ? (
            <Text fontSize={13} fontWeight="semibold" color="#f4f4f5">
              {node.label || node.text}
            </Text>
          ) : null}
          {children()}
        </View>
      );
    case "progress": {
      const pct = Math.max(0, Math.min(100, Math.round(node.progress * 100)));
      return (
        <View layout={{ flexDirection: "column", gap: 4 }}>
          {node.label ? (
            <Text fontSize={11} color="#a1a1aa">
              {node.label}
            </Text>
          ) : null}
          <View
            layout={{ height: 6, width: "100%" }}
            style={{ background: "#27272a", cornerRadius: 999 }}
          >
            <View
              layout={{ height: 6, width: `${pct}%` }}
              style={{ background: "#60a5fa", cornerRadius: 999 }}
            />
          </View>
        </View>
      );
    }
    case "table":
      return (
        <View
          layout={{ flexDirection: "column", borderWidth: 1 }}
          style={{ borderColor: "#27272a", cornerRadius: 8 }}
        >
          {node.headers.length > 0 ? (
            <View
              layout={{ flexDirection: "row", padding: 8, gap: 8 }}
              style={{ background: "#1f1f23" }}
            >
              {node.headers.map((h, i) => (
                <Text key={i} fontSize={12} fontWeight="semibold" color="#e4e4e7" layout={{ flex: 1 }}>
                  {h}
                </Text>
              ))}
            </View>
          ) : null}
          {node.rows.map((row, ri) => (
            <View key={ri} layout={{ flexDirection: "column" }}>
              <View layout={{ height: 1, width: "100%" }} style={{ background: "#27272a" }} />
              <View layout={{ flexDirection: "row", padding: 8, gap: 8 }}>
                {row.map((cell, ci) => (
                  <Text key={ci} fontSize={12} color="#d4d4d8" layout={{ flex: 1 }}>
                    {cell}
                  </Text>
                ))}
              </View>
            </View>
          ))}
        </View>
      );
    case "divider":
      return (
        <View
          layout={{ height: 1, width: "100%", marginVertical: 4 }}
          style={{ background: "#27272a" }}
        />
      );
    default:
      return null;
  }
}

/**
 * Native NitroUI Option C declarative `LuaUiTree` renderer (15 primitives, max depth 12, max 256 nodes).
 * Runs natively on both Android and iOS at 120 Hz with 1:1 parity with Falq Web.
 */
export function LuaUiTreeView({ tree, onAction, disabled = false }: LuaUiTreeViewProps) {
  const budget: Budget = { remaining: MAX_NODES };
  return (
    <View layout={{ flexDirection: "column", gap: 8 }}>
      {tree.title ? (
        <Text fontSize={14} fontWeight="semibold" color="#f4f4f5">
          {tree.title}
        </Text>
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
    </View>
  );
}
