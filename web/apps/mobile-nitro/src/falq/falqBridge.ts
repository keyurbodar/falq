import {
  diffWithBlood,
  getFalqCoreNative,
  highlightWithBlood,
  renderVtWithBlood,
} from "app-falqcore";

export { diffWithBlood, getFalqCoreNative, highlightWithBlood, renderVtWithBlood };

export interface ParsedPairLink {
  readonly server_url: string;
  readonly token: string;
}

/**
 * Parses a `falq://pair?url=...&token=...` URI using Blood's `libfalq_core` when available,
 * with a pure-TS fallback for JS tests.
 */
export function parseFalqPairUri(uri: string): ParsedPairLink | null {
  const native = getFalqCoreNative();
  if (native) {
    const raw = native.parsePairUri(uri);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as ParsedPairLink;
    } catch {
      return null;
    }
  }
  const trimmed = uri.trim();
  if (!trimmed.startsWith("falq://pair?")) return null;
  const params = new URLSearchParams(trimmed.slice("falq://pair?".length));
  const serverUrl = (params.get("url") ?? params.get("s") ?? "").trim();
  const token = (params.get("token") ?? params.get("t") ?? "").trim();
  if (!serverUrl || !token) return null;
  return { server_url: serverUrl, token };
}

/**
 * Redeems a single-use Falq pairing token directly against the user's self-hosted `bin/falq` server.
 * Zero Clerk, zero cloud relay.
 */
export async function redeemFalqPairing(
  link: ParsedPairLink,
  device: { readonly deviceId: string; readonly platform: "android" | "ios"; readonly label: string },
): Promise<{ readonly access_key: string; readonly environment_id: string; readonly server_url: string }> {
  const base = link.server_url.replace(/\/+$/, "");
  const res = await fetch(`${base}/api/v1/pairing/redeem`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      token: link.token,
      device_id: device.deviceId,
      platform: device.platform,
      label: device.label,
    }),
  });
  if (!res.ok) {
    throw new Error(`Pairing failed (${res.status})`);
  }
  return (await res.json()) as {
    readonly access_key: string;
    readonly environment_id: string;
    readonly server_url: string;
  };
}
