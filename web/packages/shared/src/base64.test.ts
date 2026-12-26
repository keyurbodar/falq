import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { decodeBase64, encodeBase64Url } from "./base64.ts";

describe("base64", () => {
  it("agrees with Effect's codecs at every padding", () => {
    for (let length = 0; length < 70; length += 1) {
      const bytes = Uint8Array.from({ length }, (_, index) => (index * 83 + length * 7) % 256);
      expect(encodeBase64Url(bytes)).toBe(Base64Url.encode(bytes));
      expect(decodeBase64(Base64.encode(bytes))).toEqual(bytes);
    }
  });

  it("rejects what Effect's decoder rejects", () => {
    for (const value of ["a", "ab", "abc", "ab=c", "a===", "ab-_", "ab c", "é==="]) {
      expect(Result.isSuccess(Base64.decode(value))).toBe(false);
      expect(decodeBase64(value)).toBeNull();
    }
  });
});
