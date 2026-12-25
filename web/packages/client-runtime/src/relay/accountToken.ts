import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";

/**
 * The claims of a T3 Connect account token, unverified, or null when it is not a JWT. Never
 * authorize on them. `relayJwt` decodes the same, but brings the JOSE and crypto modules with it.
 */
export function accountTokenClaims(token: string): Readonly<Record<string, unknown>> | null {
  const [header, payload, signature, ...rest] = token.split(".");
  if (!header || !payload || signature === undefined || rest.length > 0) return null;
  const decoded = Base64Url.decodeString(payload);
  if (Result.isFailure(decoded)) return null;
  try {
    const claims: unknown = JSON.parse(decoded.success);
    return typeof claims === "object" && claims !== null && !Array.isArray(claims)
      ? (claims as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The account a token belongs to, or null when it names none. */
export function tokenAccountId(token: string): string | null {
  const sub = accountTokenClaims(token)?.sub;
  return typeof sub === "string" && sub.length > 0 ? sub : null;
}
