import { t3Platform } from "../platform/native.ts";

export type FalqRouteKind = "lan" | "tailscale" | "public";

/** Direct LAN/Tailscale routes get a 150ms head-start over public WAN routes. */
export const DIRECT_ROUTE_HEAD_START_MS = 150;
export const DEFAULT_ROUTE_RACE_TIMEOUT_MS = 5_000;

const ROUTES_CACHE_FILE = "falq-environment-routes.json";

export interface RaceFalqRoutesOptions {
  readonly headStartMs?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type RouteProbeResult = boolean | { readonly ok: boolean };

export type RouteProbeFn = (url: string, signal: AbortSignal) => Promise<RouteProbeResult>;

export interface RacedFalqRoute {
  readonly url: string;
  readonly kind: FalqRouteKind;
  readonly latencyMs: number;
}

function normalizeRouteUrl(url: string): string | null {
  const trimmed = url.trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

function extractHostname(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    return parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return null;
  }
}

function parseIpv4Octets(host: string): readonly [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

/**
 * Classifies a Falq server URL into `"lan"`, `"tailscale"`, or `"public"`.
 * - `"tailscale"`: `100.64.0.0/10` (CGNAT), `fd7a:115c:a1e0::/48`, or `.ts.net` MagicDNS.
 * - `"lan"`: loopback, RFC1918 (`10/8`, `172.16/12`, `192.168/16`), link-local, ULA IPv6,
 *   `.local`/`.lan`/`.home`/`.internal`, or unqualified single-label hostnames.
 * - `"public"`: all public IPv4/IPv6 addresses and public DNS domains.
 */
export function classifyRoute(url: string): FalqRouteKind {
  const host = extractHostname(url);
  if (!host) return "public";

  if (host.endsWith(".ts.net") || host.endsWith(".tailscale.net")) {
    return "tailscale";
  }
  if (host.startsWith("fd7a:115c:a1e0:")) {
    return "tailscale";
  }

  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    const [a, b] = ipv4;
    if (a === 100 && b >= 64 && b <= 127) return "tailscale";
    if (a === 127) return "lan";
    if (a === 10) return "lan";
    if (a === 172 && b >= 16 && b <= 31) return "lan";
    if (a === 192 && b === 168) return "lan";
    if (a === 169 && b === 254) return "lan";
    return "public";
  }

  if (host === "localhost" || host === "::1" || host.startsWith("fe80:")) {
    return "lan";
  }
  if (host.includes(":") && (host.startsWith("fc") || host.startsWith("fd"))) {
    return "lan";
  }
  if (
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".home") ||
    host.endsWith(".internal") ||
    !host.includes(".")
  ) {
    return "lan";
  }

  return "public";
}

let routesLoaded = false;
const routeStore = new Map<string, readonly string[]>();

function ensureRoutesLoaded(): void {
  if (routesLoaded) return;
  routesLoaded = true;
  try {
    const raw = t3Platform().readCacheFileSync(ROUTES_CACHE_FILE);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    for (const [envId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(value)) continue;
      const cleaned = deduplicateRoutes(
        value.filter((item): item is string => typeof item === "string"),
      );
      if (cleaned.length > 0) {
        routeStore.set(envId, cleaned);
      }
    }
  } catch {
    // Ignore platform storage errors in test/non-native environments.
  }
}

function persistRoutes(): void {
  try {
    const serialized: Record<string, readonly string[]> = {};
    for (const [envId, routes] of routeStore) {
      serialized[envId] = routes;
    }
    void t3Platform().writeCacheFile(ROUTES_CACHE_FILE, JSON.stringify(serialized));
  } catch {
    // Ignore platform storage errors in test/non-native environments.
  }
}

function deduplicateRoutes(routes: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of routes) {
    const normalized = normalizeRouteUrl(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/** Saves the ordered candidate routes (LAN / Tailscale / public WAN) for `envId`. */
export function saveEnvironmentRoutes(
  envId: string,
  routes: readonly string[],
): readonly string[] {
  ensureRoutesLoaded();
  const key = envId.trim();
  if (!key) return [];
  const cleaned = deduplicateRoutes(routes);
  if (cleaned.length === 0) {
    routeStore.delete(key);
  } else {
    routeStore.set(key, cleaned);
  }
  persistRoutes();
  return cleaned;
}

/** Returns saved candidate routes for `envId`, or an empty array when none are stored. */
export function getEnvironmentRoutes(envId: string): readonly string[] {
  ensureRoutesLoaded();
  const key = envId.trim();
  if (!key) return [];
  return routeStore.get(key) ?? [];
}

function isProbeSuccess(result: RouteProbeResult): boolean {
  return typeof result === "boolean" ? result : result.ok === true;
}

/**
 * Races multiple candidate routes for a Falq environment, giving direct LAN and Tailscale
 * routes a 150ms head-start over public WAN routes so Wi-Fi <-> 5G handoffs pick the fastest
 * live route cleanly. If all direct routes fail before the head-start window expires, WAN
 * probes launch immediately without waiting out the remainder of the 150ms delay.
 */
export async function raceFalqRoutes(
  routes: readonly string[],
  probeFn: RouteProbeFn,
  options: RaceFalqRoutesOptions = {},
): Promise<RacedFalqRoute | null> {
  const uniqueRoutes = deduplicateRoutes(routes);
  if (uniqueRoutes.length === 0) return null;
  if (options.signal?.aborted) return null;

  const headStartMs = Math.max(0, options.headStartMs ?? DIRECT_ROUTE_HEAD_START_MS);
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_ROUTE_RACE_TIMEOUT_MS);

  const directRoutes: Array<{ readonly url: string; readonly kind: FalqRouteKind }> = [];
  const wanRoutes: Array<{ readonly url: string; readonly kind: FalqRouteKind }> = [];

  for (const url of uniqueRoutes) {
    const kind = classifyRoute(url);
    if (kind === "lan" || kind === "tailscale") {
      directRoutes.push({ url, kind });
    } else {
      wanRoutes.push({ url, kind });
    }
  }

  return new Promise<RacedFalqRoute | null>((resolve) => {
    const controller = new AbortController();
    const startedAt = Date.now();
    let settled = false;
    let wanLaunched = false;
    let directRemaining = directRoutes.length;
    let totalRemaining = uniqueRoutes.length;
    let headStartTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      clearTimeout(headStartTimer);
      clearTimeout(timeoutTimer);
      options.signal?.removeEventListener("abort", onExternalAbort);
    };

    const finish = (winner: RacedFalqRoute | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      controller.abort();
      resolve(winner);
    };

    const onExternalAbort = () => finish(null);
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });

    timeoutTimer = setTimeout(() => finish(null), timeoutMs);

    const launchProbe = (entry: { readonly url: string; readonly kind: FalqRouteKind }, isDirect: boolean) => {
      if (settled) return;
      const probeStart = Date.now();
      Promise.resolve()
        .then(() => probeFn(entry.url, controller.signal))
        .then(
          (result) => {
            if (settled) return;
            if (isProbeSuccess(result)) {
              finish({
                url: entry.url,
                kind: entry.kind,
                latencyMs: Math.max(0, Date.now() - probeStart),
              });
              return;
            }
            onProbeFailed(isDirect);
          },
          () => {
            if (settled) return;
            onProbeFailed(isDirect);
          },
        );
    };

    const launchWan = () => {
      if (settled || wanLaunched) return;
      wanLaunched = true;
      clearTimeout(headStartTimer);
      for (const entry of wanRoutes) {
        launchProbe(entry, false);
      }
    };

    const onProbeFailed = (isDirect: boolean) => {
      totalRemaining -= 1;
      if (isDirect) {
        directRemaining -= 1;
        if (directRemaining === 0 && wanRoutes.length > 0 && !wanLaunched) {
          launchWan();
          return;
        }
      }
      if (totalRemaining <= 0) {
        finish(null);
      }
    };

    if (directRoutes.length === 0) {
      launchWan();
      return;
    }

    for (const entry of directRoutes) {
      launchProbe(entry, true);
    }

    if (wanRoutes.length > 0) {
      const delay = Math.max(0, headStartMs - (Date.now() - startedAt));
      if (delay === 0) {
        launchWan();
      } else {
        headStartTimer = setTimeout(launchWan, delay);
      }
    }
  });
}
