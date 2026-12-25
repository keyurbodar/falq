/** What survives `JSON.stringify` and back unchanged. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** The path of the first part of `value` that JSON cannot carry, or `null` when all of it can. */
export function findNonJsonPath(value: unknown): string | null {
  const ancestors = new Set<object>();
  const visit = (current: unknown, path: string): string | null => {
    if (current === null || typeof current === "string" || typeof current === "boolean") {
      return null;
    }
    if (typeof current === "number") return Number.isFinite(current) ? null : path;
    if (typeof current !== "object" || ancestors.has(current)) return path;
    const prototype: unknown = Object.getPrototypeOf(current);
    const isArray = Array.isArray(current);
    // An object of another realm (an iframe) has that realm's Object.prototype.
    const isPlain = prototype === null || Object.getPrototypeOf(prototype) === null;
    if (!isArray && !isPlain) return path;
    if (Object.getOwnPropertySymbols(current).length > 0) return path;
    ancestors.add(current);
    // Array.from reads holes as undefined, which JSON would turn into null.
    const entries: Array<[string | number, unknown]> = isArray
      ? Array.from(current, (item: unknown, index) => [index, item])
      : Object.entries(current);
    for (const [key, item] of entries) {
      const found = visit(item, isArray ? `${path}[${key}]` : `${path}.${key}`);
      if (found !== null) return found;
    }
    ancestors.delete(current);
    return null;
  };
  return visit(value, "$");
}

export function isJsonValue(value: unknown): value is JsonValue {
  return findNonJsonPath(value) === null;
}

/** Throws a `TypeError` naming the first part of `value` that JSON cannot carry. */
export function assertJsonValue(value: unknown, what: string): asserts value is JsonValue {
  const path = findNonJsonPath(value);
  if (path !== null) throw new TypeError(`${what} must be plain JSON data; ${path} is not.`);
}
