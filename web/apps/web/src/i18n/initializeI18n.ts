import { initializeGT } from "gt-react";

import { loadOptionalChunk } from "../lib/chunkReloadGuard";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// Exclude en.json from Vite's glob so the unused 848 KB English catalog chunk is never emitted:
// English strings are already compiled inline by @generaltranslation/compiler.
const translationLoaders = import.meta.glob<{ default: unknown }>([
  "./translations/*.json",
  "!./translations/en.json",
]);

// English is the source text, so it never loads a chunk.
async function loadTranslations(locale: string): Promise<unknown> {
  if (locale === DEFAULT_LOCALE) return {};
  const loader = translationLoaders[`./translations/${locale}.json`];
  if (!loader) return {};
  const module = await loadOptionalChunk(loader);
  return module.default;
}

initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations,
});
