import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Base64Url from "effect/encoding/Base64Url";

import { accountTokenClaims, tokenAccountId } from "./accountToken.ts";

const token = (payload: string, header = '{"alg":"RS256"}') =>
  `${Base64Url.encode(header)}.${Base64Url.encode(payload)}.c2ln`;

describe("accountTokenClaims", () => {
  it.effect("reads what the JOSE decoder reads, and refuses what it refuses", () =>
    Effect.gen(function* () {
      const tokens = [
        token('{"sub":"user_é","exp":1700000000}'),
        token("{}"),
        token("[]"),
        token('"text"'),
        token("not json"),
        "",
        "clerk-token",
        "a.b",
        "a.!!!.c",
        `${token("{}")}.extra`,
      ];
      for (const value of tokens) {
        const jose = yield* decodeRelayJwt(value).pipe(Effect.option);
        expect(accountTokenClaims(value), value).toEqual(Option.getOrNull(jose));
      }
    }),
  );

  it("names the account only when the subject is one", () => {
    expect(tokenAccountId(token('{"sub":"user"}'))).toBe("user");
    expect(tokenAccountId(token('{"sub":""}'))).toBeNull();
    expect(tokenAccountId(token('{"sub":7}'))).toBeNull();
    expect(tokenAccountId("clerk-token")).toBeNull();
  });
});
