import { useSyncExternalStore } from "react";

import {
  getAppliedThemeSyntax,
  notifyThemeSyntaxListeners,
  subscribeToThemeSyntax,
} from "../themePalette";

export const DIFF_THEME_NAMES = {
  light: "t3-light",
  dark: "pierre-dark",
} as const;

export type DiffThemeName = string;

let customThemeResolver: ((theme: "light" | "dark") => DiffThemeName) | null = null;
let loadingCustomResolver = false;

/**
 * Pure theme-name resolver with zero `@pierre/diffs` dependency at boot.
 * Only loads `./diffRendering` lazily if a custom syntax theme palette is active.
 */
export function resolveDiffThemeNameLight(theme: "light" | "dark"): DiffThemeName {
  if (!getAppliedThemeSyntax(theme)) return DIFF_THEME_NAMES[theme];
  if (customThemeResolver) return customThemeResolver(theme);
  if (!loadingCustomResolver) {
    loadingCustomResolver = true;
    void import("./diffRendering")
      .then((module) => {
        customThemeResolver = module.resolveDiffThemeName;
        notifyThemeSyntaxListeners();
      })
      .finally(() => {
        loadingCustomResolver = false;
      });
  }
  return DIFF_THEME_NAMES[theme];
}

export function useDiffThemeName(theme: "light" | "dark"): DiffThemeName {
  return useSyncExternalStore(subscribeToThemeSyntax, () => resolveDiffThemeNameLight(theme));
}
