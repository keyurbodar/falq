const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** The bytes of padded base64, or null when `value` is not that. */
export function decodeBase64(value: string): Uint8Array | null {
  return BASE64.test(value)
    ? Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
    : null;
}

/** Unpadded base64url. */
export const encodeBase64Url = (bytes: Uint8Array): string =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
