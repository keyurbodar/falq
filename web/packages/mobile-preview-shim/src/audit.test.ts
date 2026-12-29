import { describe, expect, test } from "bun:test";
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  auditMobileLayout,
  Button,
  DARK_THEME,
  GlassView,
  ImageView,
  Label,
  LIGHT_THEME,
  MIN_TOUCH_TARGET_DP,
  MOBILE_FRAME_HEIGHT,
  MOBILE_FRAME_WIDTH,
  ModalSheet,
  PhoneFrame,
  ScrollView,
  TextField,
  useSafeAreaInsets,
  useTheme,
  View,
} from "./index.tsx";

describe("@falq/mobile-preview-shim", () => {
  test("renders clean mobile screen inside 390x844 frame with zero audit findings", () => {
    function CleanScreen(): ReactElement {
      const theme = useTheme();
      const insets = useSafeAreaInsets();
      return h(
        ScrollView,
        { layout: { flex: 1, padding: 16, gap: 12 } },
        h(
          Label,
          { testID: "header", fontSize: theme.typography.title, fontWeight: "bold" },
          `Personal Agent (${insets.top}dp top)`,
        ),
        h(
          GlassView,
          { testID: "capsule-card", cornerRadius: 16, layout: { padding: 16, gap: 12 } },
          h(Label, { fontSize: theme.typography.body }, "All systems nominal"),
          h(ImageView, {
            source: "https://example.com/avatar.png",
            width: 48,
            height: 48,
            alt: "Avatar",
          }),
          h(TextField, {
            testID: "prompt-input",
            value: "",
            placeholder: "Ask anything...",
            onChangeText: () => {},
          }),
          h(Button, {
            testID: "send-btn",
            label: "Send Message",
            tone: "primary",
            fullWidth: true,
            onPress: () => {},
          }),
        ),
        h(
          ModalSheet,
          { visible: true, title: "Quick Actions", onClose: () => {} },
          h(Button, { testID: "sheet-close", label: "Done", onPress: () => {} }),
        ),
      );
    }

    const report = auditMobileLayout(h(CleanScreen));
    expect(report.viewport).toEqual({
      width: MOBILE_FRAME_WIDTH,
      height: MOBILE_FRAME_HEIGHT,
    });
    expect(report.passed).toBe(true);
    expect(report.runtimeErrors).toHaveLength(0);
    expect(report.overflows).toHaveLength(0);
    expect(report.zeroSizeInteractive).toHaveLength(0);
    expect(report.smallTouchTargets).toHaveLength(0);
  });

  test("detects horizontal overflows exceeding 390dp viewport", () => {
    const overflowingTree = h(
      View,
      { layout: { padding: 16, gap: 8 } },
      h(
        View,
        { testID: "wide-banner", layout: { width: 420, height: 60 } },
        h(Label, null, "Too wide for iPhone/Android 390dp viewport"),
      ),
      h(
        View,
        { testID: "wide-row", layout: { flexDirection: "row", gap: 12 } },
        h(View, { testID: "col-a", layout: { width: 200, height: 48 } }),
        h(View, { testID: "col-b", layout: { width: 200, height: 48 } }),
      ),
    );

    const report = auditMobileLayout(overflowingTree);
    expect(report.passed).toBe(false);
    expect(report.overflows.length).toBeGreaterThanOrEqual(2);
    const ids = report.overflows.map((o) => o.id);
    expect(ids).toContain("wide-banner");
    expect(ids).toContain("col-b");
    const bannerOverflow = report.overflows.find((o) => o.id === "wide-banner");
    expect(bannerOverflow?.viewportWidth).toBe(390);
    expect(bannerOverflow?.overflowPx).toBeGreaterThan(0);
  });

  test("does not flag horizontal ScrollView children as viewport overflow", () => {
    const carousel = h(
      ScrollView,
      { horizontal: true, testID: "chip-rail", layout: { padding: 12, gap: 12 } },
      h(Button, { testID: "chip-1", label: "First Chip Action", onPress: () => {} }),
      h(Button, { testID: "chip-2", label: "Second Chip Action", onPress: () => {} }),
      h(Button, { testID: "chip-3", label: "Third Chip Action", onPress: () => {} }),
    );

    const report = auditMobileLayout(carousel);
    expect(report.overflows).toHaveLength(0);
    expect(report.passed).toBe(true);
  });

  test("detects touch targets smaller than 44x44dp", () => {
    const tinyButtons = h(
      View,
      { layout: { padding: 16, gap: 12 } },
      h(Button, {
        testID: "tiny-icon-btn",
        label: "X",
        layout: { width: 32, height: 32 },
        onPress: () => {},
      }),
      h(
        View,
        {
          testID: "short-pressable",
          onPress: () => {},
          layout: { width: 120, height: 36 },
        },
        h(Label, null, "Too short"),
      ),
      h(Button, { testID: "good-btn", label: "Accessible", onPress: () => {} }),
    );

    const report = auditMobileLayout(tinyButtons);
    expect(report.passed).toBe(false);
    expect(report.smallTouchTargets).toHaveLength(2);
    expect(report.smallTouchTargets.map((t) => t.id)).toEqual([
      "tiny-icon-btn",
      "short-pressable",
    ]);
    for (const finding of report.smallTouchTargets) {
      expect(finding.minRequired).toBe(MIN_TOUCH_TARGET_DP);
    }
  });

  test("detects zero-size interactive elements", () => {
    const hiddenInteractive = h(
      View,
      { layout: { padding: 16 } },
      h(View, { testID: "zero-btn", onPress: () => {}, layout: { width: 0, height: 0 } }),
    );

    const report = auditMobileLayout(hiddenInteractive);
    expect(report.passed).toBe(false);
    expect(report.zeroSizeInteractive).toHaveLength(1);
    expect(report.zeroSizeInteractive[0]?.id).toBe("zero-btn");
  });

  test("captures runtime errors thrown during component render", () => {
    function BrokenWidget(): ReactElement {
      throw new Error("Simulated NitroUI crash");
    }

    const report = auditMobileLayout(h(BrokenWidget));
    expect(report.passed).toBe(false);
    expect(report.runtimeErrors).toHaveLength(1);
    expect(report.runtimeErrors[0]?.message).toContain("Simulated NitroUI crash");
  });

  test("applies dark and light theme tokens and safe-area insets in PhoneFrame", () => {
    const darkHtml = renderToStaticMarkup(
      h(PhoneFrame, { appearance: "dark" }, h(Label, null, "Dark")),
    );
    const lightHtml = renderToStaticMarkup(
      h(PhoneFrame, { appearance: "light" }, h(Label, null, "Light")),
    );
    expect(darkHtml).toContain(`data-nitro-appearance="dark"`);
    expect(darkHtml).toContain(DARK_THEME.screen);
    expect(darkHtml).toContain("padding-top:47px");
    expect(darkHtml).toContain("padding-bottom:34px");

    expect(lightHtml).toContain(`data-nitro-appearance="light"`);
    expect(lightHtml).toContain(LIGHT_THEME.screen);
  });
});
