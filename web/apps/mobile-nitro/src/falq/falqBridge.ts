import {
  diffWithBlood,
  getFalqCoreNative,
  highlightWithBlood,
  liveHashScopeWithBlood,
  livePackSpliceWithBlood,
  livePluginTableIdWithBlood,
  liveReplicaApplyWithBlood,
  liveUnpackSpliceWithBlood,
  mirrorApplyCommitWithBlood,
  mirrorListRowsWithBlood,
  renderVtWithBlood,
} from "app-falqcore";

import { platformFetch } from "../platform/globals.ts";

export {
  diffWithBlood,
  getFalqCoreNative,
  highlightWithBlood,
  liveHashScopeWithBlood,
  livePackSpliceWithBlood,
  livePluginTableIdWithBlood,
  liveReplicaApplyWithBlood,
  liveUnpackSpliceWithBlood,
  mirrorApplyCommitWithBlood,
  mirrorListRowsWithBlood,
  renderVtWithBlood,
};

export interface ParsedPairLink {
  readonly server_url: string;
  readonly token: string;
}

export interface RedeemedFalqPairing {
  readonly access_key: string;
  readonly environment_id: string;
  readonly server_url: string;
  readonly routes?: readonly string[] | undefined;
}

function isParsedPairLink(value: unknown): value is ParsedPairLink {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.server_url === "string" &&
    candidate.server_url.trim().length > 0 &&
    typeof candidate.token === "string" &&
    candidate.token.trim().length > 0
  );
}

function isRedeemedFalqPairing(value: unknown): value is RedeemedFalqPairing {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.access_key === "string" &&
    candidate.access_key.trim().length > 0 &&
    typeof candidate.environment_id === "string" &&
    candidate.environment_id.trim().length > 0 &&
    typeof candidate.server_url === "string"
  );
}

function normalizePairScheme(uri: string): string {
  const trimmed = uri.trim();
  if (/^falq-dev:\/\/pair\?/i.test(trimmed)) {
    return `falq://pair?${trimmed.slice("falq-dev://pair?".length)}`;
  }
  return trimmed;
}

/**
 * Parses a `falq://pair?url=...&token=...` URI using Blood's `libfalq_core` when available,
 * with a pure-TS fallback for JS tests and environments without the native module.
 */
export function parseFalqPairUri(uri: string): ParsedPairLink | null {
  const normalized = normalizePairScheme(uri);
  const native = getFalqCoreNative();
  if (native) {
    const raw = native.parsePairUri(normalized);
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isParsedPairLink(parsed)) {
          return { server_url: parsed.server_url.trim(), token: parsed.token.trim() };
        }
      } catch {
        // Fall through to pure-TS parser if native output cannot be decoded.
      }
    }
  }
  if (!/^falq:\/\/pair\?/i.test(normalized)) return null;
  const params = new URLSearchParams(normalized.slice("falq://pair?".length));
  const serverUrl = (params.get("url") ?? params.get("s") ?? "").trim();
  const token = (params.get("token") ?? params.get("t") ?? "").trim();
  if (!serverUrl || !token) return null;
  return { server_url: serverUrl, token };
}

/** Normalizes a manually entered host/URL + Falq pairing token (`fp_...`) into a pair link. */
export function buildFalqPairLink(host: string, token: string): ParsedPairLink | null {
  const trimmedHost = host.trim();
  const trimmedToken = token.trim();
  if (!trimmedHost || !trimmedToken) return null;
  const parsedFromHost = parseFalqPairUri(trimmedHost);
  if (parsedFromHost !== null) return parsedFromHost;
  const hasScheme = /^https?:\/\//i.test(trimmedHost);
  const isLocal =
    /^(?:localhost|127\.0\.0\.1|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|\[?::1\]?)/i.test(
      trimmedHost,
    );
  const serverUrl = hasScheme ? trimmedHost : `${isLocal ? "http" : "https"}://${trimmedHost}`;
  return { server_url: serverUrl.replace(/\/+$/, ""), token: trimmedToken };
}

/**
 * Redeems a single-use Falq pairing token directly against the user's self-hosted `bin/falq` server.
 * Zero Clerk, zero cloud relay.
 */
export async function redeemFalqPairing(
  link: ParsedPairLink,
  device: { readonly deviceId: string; readonly platform: "android" | "ios"; readonly label: string },
): Promise<RedeemedFalqPairing> {
  const base = link.server_url.replace(/\/+$/, "");
  const res = await platformFetch(`${base}/api/v1/pairing/redeem`, {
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
  const payload: unknown = await res.json();
  if (!isRedeemedFalqPairing(payload)) {
    throw new Error("Invalid pairing response from Falq server.");
  }
  const serverUrl = payload.server_url.trim() || base;
  const rawRoutes = (payload as unknown as Record<string, unknown>).routes;
  const routes = Array.isArray(rawRoutes)
    ? rawRoutes
        .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
        .map((r) => r.trim())
    : [];
  const mergedRoutes = routes.includes(serverUrl) ? routes : [serverUrl, ...routes];
  return {
    access_key: payload.access_key,
    environment_id: payload.environment_id,
    server_url: serverUrl,
    ...(mergedRoutes.length > 0 ? { routes: mergedRoutes } : {}),
  };
}
