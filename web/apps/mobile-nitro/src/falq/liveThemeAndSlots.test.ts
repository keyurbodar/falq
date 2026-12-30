import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("nitro-ui-core", () => ({
  Platform: { OS: "android", select: (obj: Record<string, unknown>) => obj.android },
}));
vi.mock("nitro-ui-renderer", () => ({
  Appearance: {
    getColorScheme: () => "dark",
    setColorScheme: () => undefined,
    addOnColorSchemeChangedListener: () => ({ remove: () => undefined }),
  },
  ScrollView: () => null,
  Text: () => null,
  TextInput: () => null,
  View: () => null,
}));
vi.mock("app-t3voice", () => ({
  T3Voice: class {
    preferredLocales() {
      return ["en-US"];
    }
  },
}));
vi.mock("../platform/native.ts", () => ({
  t3Platform: () => ({
    readCacheFileSync: () => undefined,
    writeCacheFile: async () => undefined,
    readSystemColorPalettes: () => undefined,
  }),
}));
vi.mock("../i18n/messages.ts", () => ({
  applyLanguage: async () => undefined,
}));
vi.mock("app-falqcore", () => ({
  getFalqCoreNative: () => null,
  diffWithBlood: () => null,
  highlightWithBlood: () => null,
  renderVtWithBlood: () => null,
}));
vi.mock("../platform/globals.ts", () => ({
  platformFetch: globalThis.fetch,
}));

import { DEFAULT_MOBILE_THEME_ID, getMobileThemeVariables } from "@falq/shared/mobileTheme";
import { RoamTokens, Slots } from "@falq/sdk";

import { buildMobileModePaletteItems } from "../features/keyboard/commandPaletteItems.ts";
import { mergeThemeOverlayVariables, themeFor } from "../ui/theme.ts";
import {
  MobileExtensionHost,
  type MobileThemeSkin,
  readMobileExtensionListing,
  validateMobileThemeJson,
} from "./mobileExtensions.ts";
import { resolveMobileSlotContent } from "./MobileSlot.tsx";

describe("live theme overlay wiring", () => {
  it("normalizes both { mobile: { dark, light }, tokens } and raw { dark, light } theme skins", () => {
    const gruvbox = validateMobileThemeJson("gruvbox", {
      name: "Gruvbox",
      tokens: {
        "--color-primary": "#d79921",
        "--color-destructive": "#cc241d",
      },
      mobile: {
        dark: {
          "--color-screen": "#282828",
          "--color-foreground": "#ebdbb2",
          "--color-grouped-card": "#3c3836",
        },
        light: {
          "--color-screen": "#fbf1c7",
          "--color-foreground": "#3c3836",
        },
      },
    });

    expect(gruvbox).not.toBeNull();
    expect(gruvbox?.dark?.["--color-screen"]).toBe("#282828");
    expect(gruvbox?.dark?.["--color-primary"]).toBe("#d79921");
    expect(gruvbox?.light?.["--color-screen"]).toBe("#fbf1c7");
    expect(gruvbox?.mobile?.dark?.["--color-grouped-card"]).toBe("#3c3836");

    const baseDark = getMobileThemeVariables(DEFAULT_MOBILE_THEME_ID, "dark");
    const merged = mergeThemeOverlayVariables(baseDark, gruvbox, "dark");
    expect(merged["--color-screen"]).toBe("#282828");
    expect(merged["--color-foreground"]).toBe("#ebdbb2");
    expect(merged["--color-primary"]).toBe("#d79921");
    expect(merged["--color-danger-foreground"]).toBe("#cc241d");

    const liveTheme = themeFor(DEFAULT_MOBILE_THEME_ID, "dark", gruvbox);
    expect(liveTheme.screen).toBe("#282828");
    expect(liveTheme.foreground).toBe("#ebdbb2");
    expect(liveTheme.primary).toBe("#d79921");
    expect(liveTheme.groupedCard).toBe("#3c3836");
  });

  it("selects the active_theme extension from listing and clears overlay on default/system/material-you", () => {
    const extensions = [
      {
        id: "gruvbox",
        name: "Gruvbox",
        enabled: true,
        priority: 1,
        theme: {
          name: "Gruvbox",
          dark: { "--color-screen": "#282828", "--color-foreground": "#ebdbb2" },
        },
      },
      {
        id: "rose-pine",
        name: "Rosé Pine",
        enabled: true,
        priority: 10,
        theme: {
          name: "Rosé Pine",
          dark: { "--color-screen": "#191724", "--color-foreground": "#e0def4" },
        },
      },
    ];

    const selected = readMobileExtensionListing({ active_theme: "gruvbox", extensions });
    expect(selected.theme?.id).toBe("gruvbox");
    expect(selected.theme?.dark?.["--color-screen"]).toBe("#282828");

    for (const resetId of ["default", "system", "material-you", ""]) {
      const cleared = readMobileExtensionListing({ active_theme: resetId, extensions });
      expect(cleared.theme).toBeNull();
    }
  });

  it("applies live theme_updated events immediately on cached extensions and clears on default", async () => {
    const host = new MobileExtensionHost();
    const listing = readMobileExtensionListing({
      active_theme: "default",
      extensions: [
        {
          id: "blood",
          name: "Blood",
          enabled: true,
          theme: {
            name: "Blood",
            dark: { "--color-screen": "#120608", "--color-primary": "#dc2626" },
          },
        },
      ],
    });
    await host.applyListing(listing, {
      httpBaseUrl: "http://127.0.0.1:4311",
      fetchFn: async () => new Response("{}", { status: 500 }),
    });
    expect(host.getActiveTheme()).toBeNull();

    host.applyThemeFromServerEvent("blood");
    expect(host.getActiveTheme()?.id).toBe("blood");

    host.applyThemeFromServerEvent("default");
    expect(host.getActiveTheme()).toBeNull();
    host.dispose();
  });
});

describe("MobileSlot resolution and Command Palette mode items", () => {
  it("returns empty content when no slots exist, and resolves active slots + declarative panels", () => {
    const host = new MobileExtensionHost();
    expect(resolveMobileSlotContent(host, "home.header")).toEqual({
      components: [],
    });

    const SampleWidget = () => null;
    const reg = host.registry.stage({
      id: "status-bar",
      versionHash: "v1",
      topoOrder: 0,
      caps: new Set(["ui_slots"]),
      trustScope: "user",
    });
    reg.addSlot(Slots.SidebarHeader, SampleWidget as never);
    host.registry.activate(reg);
    host.registerMobileSlot("thread-banner", "v1", "thread.header", SampleWidget);

    const resolved = resolveMobileSlotContent(host, "home.header");
    expect(resolved.components).toHaveLength(1);
    expect(resolved.components[0]?.extId).toBe("status-bar");

    const threadResolved = resolveMobileSlotContent(host, "thread.header");
    expect(threadResolved.components).toHaveLength(1);
    expect(threadResolved.components[0]?.extId).toBe("thread-banner");

    // Quarantining the extension hides its slot component cleanly.
    host.registry.quarantine("status-bar", "crashed twice");
    const afterQuarantine = resolveMobileSlotContent(host, "home.header");
    expect(afterQuarantine.components).toHaveLength(0);
    host.dispose();
  });

  it("builds Command Palette items only for enabled mountable mobile modes", () => {
    const opened: string[] = [];
    const listing = readMobileExtensionListing({
      extensions: [
        {
          id: "notes",
          name: "Notes",
          enabled: true,
          ui_surfaces: ["mobile", "web"],
          bundle_url: "/ext/notes/mobile.js",
          chrome: "full",
          caps: ["ui_slots"],
        },
        {
          id: "web-only",
          name: "Web Dashboard",
          enabled: true,
          ui_surfaces: ["web"],
          bundle_url: "",
          caps: ["ui_slots"],
        },
      ],
    });

    const items = buildMobileModePaletteItems(listing.allExtensions, (id) => opened.push(id));
    expect(items.map((i) => i.key)).toEqual(["mode:notes"]);
    items[0]?.run();
    expect(opened).toEqual(["notes"]);
  });

  it("preserves base variables when overlay is null", () => {
    const base = getMobileThemeVariables(DEFAULT_MOBILE_THEME_ID, "light");
    const skin: MobileThemeSkin | null = null;
    expect(mergeThemeOverlayVariables(base, skin, "light")).toBe(base);
  });

  it("supports all 8 Pi Roam semantic tokens and the 4 P2 WS events on Android", () => {
    const host = new MobileExtensionHost();
    const Comp = () => null;
    const reg = host.registry.stage({
      id: "pi-roam-mobile",
      versionHash: "v1",
      topoOrder: 0,
      caps: new Set(["ui_replace", "ui_slots"]),
      trustScope: "user",
    });
    for (const token of Object.values(RoamTokens)) {
      reg.addLayer("wrap", token as never, Comp as never);
    }
    host.registry.activate(reg);
    for (const token of Object.values(RoamTokens)) {
      expect(host.registry.resolveToken(token).layers).toHaveLength(1);
    }

    const received: string[] = [];
    for (const name of ["extension_reload", "theme_changed", "mode_changed", "request_resolved"] as const) {
      host.topics.subscribe(name, () => received.push(name));
      host.handleExtensionEvent({ name, data: { ok: true } });
    }
    expect(received).toEqual([
      "extension_reload",
      "theme_changed",
      "mode_changed",
      "request_resolved",
    ]);
    host.dispose();
  });
});
