import { COLOR_SWATCH_ROWS } from "@falq/client-runtime/color-picker";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";
import { useLayoutEffect, useRef, useState } from "react";

import { useMessages } from "../i18n/messages.ts";
import { ColorSheet } from "./ColorSheet.tsx";
import { Icon } from "./Icon.tsx";
import { Pressable } from "./Pressable.tsx";
import { useTheme } from "./theme.ts";
import { dismissKeyboard, pickSystemColor } from "./uikit.ts";

/** A color as a round well; a tap opens the system's picker, or a sheet of swatches on Android. */
export function ColorRow(props: {
  readonly label: string;
  /** Undefined for the default color. */
  readonly value: string | undefined;
  /** Writes the color out beside its well. */
  readonly showsValue?: boolean;
  /** Offers to go back to the default color. */
  readonly canClear?: boolean;
  readonly disabled?: boolean;
  /** Called once the picker closed, with the last color. */
  readonly onPick: (color: string | undefined) => unknown;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { label, disabled = false, canClear = false } = props;
  /** What the picker shows, until it closed and that is saved. */
  const [picked, setPicked] = useState<{ readonly color: string | undefined } | null>(null);
  const [swatchesOpen, setSwatchesOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const last = useRef<{ readonly color: string | undefined } | null>(null);
  // The picker stays open while the page changes, and its color belongs on what is saved by then.
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });
  const color = picked === null ? props.value : picked.color;
  const show = (next: string | undefined) => {
    last.current = { color: next };
    setPicked(last.current);
  };
  const save = async () => {
    const pick = last.current;
    last.current = null;
    if (pick !== null && pick.color !== latest.current.value) {
      await latest.current.onPick(pick.color);
    }
    // Not when the picker was opened again meanwhile.
    if (last.current === null) setPicked(null);
  };
  const open = () => {
    dismissKeyboard();
    if (Platform.OS === "ios") pickSystemColor(label, color, show, () => void save());
    else setSwatchesOpen((was) => !was);
  };
  const pickInline = (next: string | undefined) => {
    show(next);
    setSwatchesOpen(false);
    void save();
  };
  const quickSwatches = COLOR_SWATCH_ROWS[0] ?? [];
  const text =
    color === undefined
      ? m(msg({ context: "the color when none is chosen" })`Default`)
      : props.showsValue === true
        ? color
        : null;
  return (
    <>
      <Pressable
        disabled={disabled}
        onPress={open}
        accessibilityTitle={[label, text ?? color].join(", ")}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          height: 48,
          paddingLeft: 18,
          paddingRight: 18,
        }}
        style={{ opacity: disabled ? 0.45 : 1 }}
      >
        <Text
          fontSize={17}
          color={theme.foreground}
          numberOfLines={1}
          ellipsizeMode="tail"
          layout={{ flex: 1 }}
        >
          {label}
        </Text>
        {text === null ? null : (
          <Text fontSize={15} color={theme.secondary} numberOfLines={1}>
            {text}
          </Text>
        )}
        {/* The system's picker has no way to choose none. */}
        {Platform.OS === "ios" && canClear && color !== undefined && !disabled ? (
          <Pressable
            onPress={() => {
              show(undefined);
              void save();
            }}
            accessibilityTitle={m(msg("Use default"))}
            layout={{
              width: 44,
              height: 44,
              marginRight: -12,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="xmark.circle.fill" size={18} color={theme.tertiary} />
          </Pressable>
        ) : null}
        {color === undefined ? null : (
          <View
            layout={{ width: 28, height: 28, borderWidth: 1 }}
            style={{ background: color, borderColor: theme.border, cornerRadius: 14 }}
          />
        )}
      </Pressable>
      {Platform.OS !== "ios" && swatchesOpen && !disabled ? (
        <View
          layout={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 10,
            paddingLeft: 18,
            paddingRight: 18,
            paddingBottom: 12,
          }}
        >
          {quickSwatches.map(({ color: swatchColor, label: swatchLabel }) => {
            const selected = color?.toLowerCase() === swatchColor.toLowerCase();
            return (
              <Pressable
                key={swatchColor}
                onPress={() => pickInline(swatchColor)}
                accessibilityTitle={m(swatchLabel)}
                layout={{
                  width: 32,
                  height: 32,
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: selected ? 2 : 0,
                }}
                style={{ borderColor: theme.foreground, cornerRadius: 16 }}
              >
                <View
                  layout={{ width: 24, height: 24, borderWidth: 1 }}
                  style={{
                    background: swatchColor,
                    borderColor: theme.border,
                    cornerRadius: 12,
                  }}
                />
              </Pressable>
            );
          })}
          {canClear && color !== undefined ? (
            <Pressable
              onPress={() => pickInline(undefined)}
              accessibilityTitle={m(msg("Use default"))}
              layout={{
                height: 30,
                paddingHorizontal: 10,
                alignItems: "center",
                justifyContent: "center",
                borderWidth: 1,
              }}
              style={{
                background: theme.secondaryFill,
                borderColor: theme.border,
                cornerRadius: 15,
              }}
            >
              <Text fontSize={12} color={theme.foreground}>
                {m(msg({ context: "the color when none is chosen" })`Default`)}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            onPress={() => {
              setSwatchesOpen(false);
              setSheetOpen(true);
            }}
            accessibilityTitle={m(msg("More colors"))}
            layout={{
              height: 30,
              paddingHorizontal: 10,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1,
            }}
            style={{
              background: theme.secondaryFill,
              borderColor: theme.border,
              cornerRadius: 15,
            }}
          >
            <Text fontSize={12} color={theme.foreground}>
              {m(msg("Custom"))}
            </Text>
          </Pressable>
        </View>
      ) : null}
      {sheetOpen ? (
        <ColorSheet
          title={label}
          color={color}
          canClear={canClear}
          onChange={show}
          onClose={() => {
            setSheetOpen(false);
            void save();
          }}
        />
      ) : null}
    </>
  );
}
