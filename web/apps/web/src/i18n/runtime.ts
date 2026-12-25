import { onLocaleChange, setLocale } from "gt-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { DEFAULT_LOCALE, resolveWebLocaleSelection } from "./locales";

const listeners = new Set<() => void>();
let formattingLocale: string | undefined;
let requested: ReturnType<typeof resolveWebLocaleSelection> | undefined;
let pending = Promise.resolve();
let pendingSettled = true;
let started = false;

async function activate(selection: ReturnType<typeof resolveWebLocaleSelection>): Promise<void> {
  let next = selection.formattingLocale;
  try {
    await setLocale(selection.catalogLocale);
  } catch (error) {
    if (requested !== selection) return;
    console.warn("Could not load language", selection.catalogLocale, error);
    // A failed switch keeps the working catalog. On startup a stale cookie isn't a loaded catalog.
    if (started) return;
    await setLocale(DEFAULT_LOCALE);
    next = undefined;
  }
  if (requested !== selection) return;
  started = true;
  applyFormatting(next);
}

function applyFormatting(next: string | undefined) {
  if (formattingLocale === next) return;
  formattingLocale = next;
  for (const listener of listeners) listener();
}

function applyLanguageSetting(): void {
  // Not desktopBridge.getSystemLocale(): that is the regional/time locale, not the UI language.
  const selection = resolveWebLocaleSelection(
    getClientSettings().language,
    navigator.languages,
    window.desktopBridge?.getPreferredSystemLanguages(),
  );
  if (
    requested?.catalogLocale === selection.catalogLocale &&
    requested.formattingLocale === selection.formattingLocale
  )
    return;
  requested = selection;
  // Default English strings are compiled inline and initializeGT already starts on DEFAULT_LOCALE,
  // so startup does not need an async setLocale round-trip before first render.
  if (!started && selection.catalogLocale === DEFAULT_LOCALE) {
    started = true;
    applyFormatting(selection.formattingLocale);
    pending = Promise.resolve();
    pendingSettled = true;
    return;
  }
  pendingSettled = false;
  const run = activate(selection).finally(() => {
    if (pending === run) pendingSettled = true;
  });
  pending = run;
}

export function startI18n(): void {
  // GT notifies the provider before setLocale resolves; the same catalog can also change region without notifying.
  onLocaleChange((locale) => {
    if (requested?.catalogLocale === locale) applyFormatting(requested.formattingLocale);
  });
  subscribeClientSettings(applyLanguageSetting);
  window.addEventListener("languagechange", applyLanguageSetting);
  applyLanguageSetting();
}

export function isLocaleReady(): boolean {
  return started && pendingSettled;
}

export function whenLocaleReady(): Promise<void> {
  if (pendingSettled) return Promise.resolve();
  return (async () => {
    // Settings hydration can supersede the initial selection while its catalog loads.
    let current;
    do {
      current = pending;
      await current;
    } while (current !== pending);
  })();
}

export function subscribeI18n(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getFormattingLocale(): string | undefined {
  return formattingLocale;
}
