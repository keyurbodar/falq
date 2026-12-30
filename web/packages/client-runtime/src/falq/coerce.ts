/**
 * Shared pure-TS defensive coercion & query helpers for Falq client-runtime modules.
 * Zero `effect/Schema` overhead.
 */
import * as DateTime from "effect/DateTime";

export const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export const rawObj = (raw: unknown): Record<string, unknown> =>
  raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};

export const asArray = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [];

export const asString = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

export const asTrimmed = (value: unknown, fallback = ""): string => {
  const s = typeof value === "string" ? value.trim() : "";
  return s === "" ? fallback : s;
};

export const asOptString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

export const asNumber = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value)
    ? value
    : typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))
      ? Number(value)
      : fallback;

export const asNonNegInt = (value: unknown, fallback = 0): number =>
  Math.max(0, Math.floor(asNumber(value, fallback)));

export const asPositiveInt = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) return Math.floor(value);
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return parsed >= 1 ? parsed : null;
  }
  return null;
};

export const asBoolean = (value: unknown, fallback = false): boolean =>
  typeof value === "boolean" ? value : fallback;

export const asStringArray = (value: unknown): ReadonlyArray<string> =>
  asArray(value).filter((item): item is string => typeof item === "string");

export const toUtc = (ms: number): DateTime.Utc => DateTime.makeUnsafe(Math.max(0, ms));

export function cleanQuery(
  raw: Record<string, string | number | boolean | undefined>,
): Record<string, string | number> | undefined {
  const out: Record<string, string | number> = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    if (typeof v === "string" && v.trim() === "") continue;
    out[k] = typeof v === "boolean" ? (v ? "1" : "0") : v;
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

export function cleanBody(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function stringRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(asRecord(raw))) {
    if (typeof v === "string" && v.trim() !== "") out[k] = v.trim();
  }
  return out;
}

export const asObj = asRecord;
export const arr = (r: Readonly<Record<string, unknown>>, k: string): ReadonlyArray<unknown> => asArray(r[k]);
export const str = (r: Readonly<Record<string, unknown>>, k: string): string => asString(r[k]);
export const strArr = (r: Readonly<Record<string, unknown>>, k: string): ReadonlyArray<string> => asStringArray(r[k]);
export const strOr = (r: Readonly<Record<string, unknown>>, a: string, b: string): string => asString(r[a]) || asString(r[b]);
