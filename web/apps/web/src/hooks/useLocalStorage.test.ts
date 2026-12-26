import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  booleanCodec,
  getLocalStorageItem,
  jsonCodec,
  literalCodec,
  LocalStorageOperationError,
  nullableCodec,
  numberCodec,
  readLocalStorageValue,
  removeLocalStorageItem,
  setLocalStorageItem,
  stringCodec,
  writeLocalStorageValue,
} from "./useLocalStorage";

const TEST_KEY = "t3code:test:useLocalStorage";

afterEach(() => {
  removeLocalStorageItem(TEST_KEY);
});

describe("useLocalStorage codecs and helpers", () => {
  it("round-trips string, boolean, number, nullable, literal, and json codecs", () => {
    setLocalStorageItem(TEST_KEY, "hello", stringCodec);
    expect(getLocalStorageItem(TEST_KEY, stringCodec)).toBe("hello");

    setLocalStorageItem(TEST_KEY, true, booleanCodec);
    expect(getLocalStorageItem(TEST_KEY, booleanCodec)).toBe(true);

    setLocalStorageItem(TEST_KEY, 42.5, numberCodec);
    expect(getLocalStorageItem(TEST_KEY, numberCodec)).toBe(42.5);

    const nullableNum = nullableCodec(numberCodec);
    setLocalStorageItem(TEST_KEY, null, nullableNum);
    expect(getLocalStorageItem(TEST_KEY, nullableNum)).toBeNull();
    setLocalStorageItem(TEST_KEY, 128, nullableNum);
    expect(getLocalStorageItem(TEST_KEY, nullableNum)).toBe(128);

    const modeCodec = literalCodec(["app", "browser"] as const);
    setLocalStorageItem(TEST_KEY, "browser", modeCodec);
    expect(getLocalStorageItem(TEST_KEY, modeCodec)).toBe("browser");

    const objCodec = jsonCodec<{ readonly count: number }>((raw) => {
      if (typeof raw !== "object" || raw === null || typeof (raw as { count?: unknown }).count !== "number") {
        throw new TypeError("Invalid object");
      }
      return { count: (raw as { count: number }).count };
    });
    setLocalStorageItem(TEST_KEY, { count: 7 }, objCodec);
    expect(getLocalStorageItem(TEST_KEY, objCodec)).toEqual({ count: 7 });
  });

  it("remains wire-compatible with legacy Effect Schema.Codec callers", () => {
    setLocalStorageItem(TEST_KEY, true, booleanCodec);
    expect(getLocalStorageItem(TEST_KEY, Schema.Boolean)).toBe(true);

    setLocalStorageItem(TEST_KEY, "abc", Schema.String);
    expect(getLocalStorageItem(TEST_KEY, stringCodec)).toBe("abc");

    writeLocalStorageValue(TEST_KEY, (prev) => `${prev}!`, "", stringCodec);
    expect(readLocalStorageValue(TEST_KEY, "", Schema.String)).toBe("abc!");
  });

  it("throws LocalStorageOperationError with _tag, operation, storageKey, cause, and message", () => {
    setLocalStorageItem(TEST_KEY, "not-a-boolean", stringCodec);
    let caught: unknown;
    try {
      getLocalStorageItem(TEST_KEY, booleanCodec);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LocalStorageOperationError);
    expect(caught).toBeInstanceOf(Error);
    const err = caught as LocalStorageOperationError;
    expect(err._tag).toBe("LocalStorageOperationError");
    expect(err.operation).toBe("decode");
    expect(err.storageKey).toBe(TEST_KEY);
    expect(err.cause).toBeInstanceOf(Error);
    expect(err.message).toBe(`Failed to decode local storage item ${TEST_KEY}.`);
  });

  it("falls back to initialValue on corrupt or mismatched storage in readLocalStorageValue", () => {
    setLocalStorageItem(TEST_KEY, "invalid", stringCodec);
    expect(readLocalStorageValue(TEST_KEY, 99, numberCodec)).toBe(99);
  });
});
