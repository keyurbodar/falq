import { Debouncer } from "@tanstack/react-pacer";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { clampHtmlRenderFitHeight } from "@t3tools/shared/htmlRender";

import {
  jsonCodec,
  readLocalStorageValue,
  writeLocalStorageValue,
} from "~/hooks/useLocalStorage";

const STORAGE_KEY = "t3code:html-render-heights:v1";
const MAX_MEASUREMENTS = 200;
const Measurements = jsonCodec<Array<readonly [string, number]>>((raw) => {
  if (!Array.isArray(raw)) throw new TypeError("Expected array");
  return raw.map((entry) => {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== "string" ||
      typeof entry[1] !== "number" ||
      !Number.isInteger(entry[1])
    ) {
      throw new TypeError("Expected [string, int] tuple");
    }
    return [entry[0], entry[1]] as const;
  });
});

const pending = new Map<string, number>();

function flush() {
  if (pending.size === 0) return;
  writeLocalStorageValue(
    STORAGE_KEY,
    (saved) => [...saved.filter(([key]) => !pending.has(key)), ...pending].slice(-MAX_MEASUREMENTS),
    [],
    Measurements,
    { keepRejected: true },
  );
  pending.clear();
}

const save = new Debouncer(flush, { wait: 500 });

export function renderHeightKey(environmentId: EnvironmentId, attachmentId: string, width: number) {
  return JSON.stringify([environmentId, attachmentId, Math.round(width)]);
}

export function rememberRenderHeight(key: string, height: number) {
  pending.delete(key);
  pending.set(key, clampHtmlRenderFitHeight(height));
  if (pending.size > MAX_MEASUREMENTS) pending.delete(pending.keys().next().value!);
  window.addEventListener("pagehide", flush, { once: true });
  save.maybeExecute();
}

export function readRenderHeights() {
  const saved = readLocalStorageValue(STORAGE_KEY, [], Measurements);
  return new Map([...saved.slice(-MAX_MEASUREMENTS), ...pending]);
}
