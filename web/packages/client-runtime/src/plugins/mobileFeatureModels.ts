import { type DerivedThemePreview, deriveWcagThemePreview } from "./declarativeUi.ts";
import {
  buildMobileThemeSkinFromDerived,
  type MobileThemeSkin,
  type ThemeStudioSeedInput,
} from "./themes.ts";
import { buildFalqAuthHeaders, type MobileServerConnection } from "./transport.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const asPositiveInt = (value: unknown, fallback = 1): number => {
  const num = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(num) && num >= 1 ? Math.trunc(num) : fallback;
};

const normalizeBase = (url: string): string => url.trim().replace(/\/+$/, "");

// ---- Pairing URI Parsing & Redemption ----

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
  if (!isRecord(value)) return false;
  return (
    typeof value.server_url === "string" &&
    value.server_url.trim().length > 0 &&
    typeof value.token === "string" &&
    value.token.trim().length > 0
  );
}

function isRedeemedFalqPairing(value: unknown): value is RedeemedFalqPairing {
  if (!isRecord(value)) return false;
  return (
    typeof value.access_key === "string" &&
    value.access_key.trim().length > 0 &&
    typeof value.environment_id === "string" &&
    value.environment_id.trim().length > 0 &&
    typeof value.server_url === "string"
  );
}

export function parseFalqPairUri(
  uri: string,
  nativeParsePairUri?: (normalized: string) => string | null | undefined,
): ParsedPairLink | null {
  const trimmed = uri.trim();
  const normalized = /^falq-dev:\/\/pair\?/i.test(trimmed)
    ? `falq://pair?${trimmed.slice("falq-dev://pair?".length)}`
    : trimmed;
  if (nativeParsePairUri) {
    const raw = nativeParsePairUri(normalized);
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isParsedPairLink(parsed)) {
          return { server_url: parsed.server_url.trim(), token: parsed.token.trim() };
        }
      } catch {
        // Fall through to pure-TS parser.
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

export function buildFalqPairLink(
  host: string,
  token: string,
  nativeParsePairUri?: (normalized: string) => string | null | undefined,
): ParsedPairLink | null {
  const trimmedHost = host.trim();
  const trimmedToken = token.trim();
  if (!trimmedHost || !trimmedToken) return null;
  const parsedFromHost = parseFalqPairUri(trimmedHost, nativeParsePairUri);
  if (parsedFromHost !== null) return parsedFromHost;
  const hasScheme = /^https?:\/\//i.test(trimmedHost);
  const isLocal =
    /^(?:localhost|127\.0\.0\.1|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|\[?::1\]?)/i.test(
      trimmedHost,
    );
  const serverUrl = hasScheme ? trimmedHost : `${isLocal ? "http" : "https"}://${trimmedHost}`;
  return { server_url: serverUrl.replace(/\/+$/, ""), token: trimmedToken };
}

export async function redeemFalqPairing(
  link: ParsedPairLink,
  device: { readonly deviceId: string; readonly platform: "android" | "ios"; readonly label: string },
  fetchFn: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<RedeemedFalqPairing> {
  const base = link.server_url.replace(/\/+$/, "");
  const res = await fetchFn(`${base}/api/v1/pairing/redeem`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      token: link.token,
      device_id: device.deviceId,
      platform: device.platform,
      label: device.label,
    }),
  });
  if (!res.ok) throw new Error(`Pairing failed (${res.status})`);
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

// ---- Diff Review Annotations & Attribution ----

export interface DiffReviewReply {
  readonly id: string;
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
}

export interface DiffReviewAnnotation {
  readonly id: string;
  readonly threadId: string;
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly body: string;
  readonly resolved: boolean;
  readonly author: string;
  readonly createdAt: string;
  readonly replies: readonly DiffReviewReply[];
}

export interface DiffLineAttribution {
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly source: "ai" | "human";
  readonly agentName?: string;
  readonly model?: string;
}

export interface AttributionSummary {
  readonly aiLines: number;
  readonly humanLines: number;
  readonly totalLines: number;
  readonly aiPercent: number;
}

export function parseDiffReviewAnnotation(raw: unknown): DiffReviewAnnotation | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id).trim();
  const body = asString(raw.body ?? raw.text ?? raw.comment).trim();
  if (!id || !body) return null;
  const startLine = asPositiveInt(raw.startLine ?? raw.start_line ?? raw.line, 1);
  const endLine = Math.max(
    startLine,
    asPositiveInt(raw.endLine ?? raw.end_line ?? startLine, startLine),
  );
  const rawReplies = Array.isArray(raw.replies) ? raw.replies : [];
  const replies: DiffReviewReply[] = [];
  for (const r of rawReplies) {
    if (!isRecord(r)) continue;
    const replyBody = asString(r.body ?? r.text).trim();
    if (!replyBody) continue;
    replies.push({
      id: asString(r.id, `reply-${replies.length + 1}`),
      author: asString(r.author, "User"),
      body: replyBody,
      createdAt: asString(r.createdAt ?? r.created_at),
    });
  }
  return {
    id,
    threadId: asString(raw.threadId ?? raw.thread_id),
    filePath: asString(raw.filePath ?? raw.file_path ?? raw.path, "(file)"),
    startLine,
    endLine,
    body,
    resolved: raw.status === "resolved" || raw.resolved === true,
    author: asString(raw.author, "Reviewer"),
    createdAt: asString(raw.createdAt ?? raw.created_at),
    replies,
  };
}

export function parseDiffLineAttribution(
  raw: unknown,
  fallbackFilePath?: string,
): DiffLineAttribution | null {
  if (!isRecord(raw)) return null;
  const filePath = asString(
    raw.filePath ?? raw.file_path ?? raw.file ?? raw.path,
    fallbackFilePath ?? "",
  ).trim();
  if (!filePath) return null;
  const startLine = asPositiveInt(raw.startLine ?? raw.start_line, 1);
  const endLine = Math.max(startLine, asPositiveInt(raw.endLine ?? raw.end_line, startLine));
  const rawSource = asString(raw.source ?? raw.origin ?? raw.author_kind).toLowerCase();
  const source: "ai" | "human" = rawSource === "human" || rawSource === "user" ? "human" : "ai";
  const agentName = asString(raw.agentName ?? raw.agent_name).trim() || undefined;
  const model = asString(raw.model).trim() || undefined;
  return {
    filePath,
    startLine,
    endLine,
    source,
    ...(agentName ? { agentName } : {}),
    ...(model ? { model } : {}),
  };
}

export function reduceReviewAnnotationsPayload(
  current: readonly DiffReviewAnnotation[],
  payload: unknown,
): readonly DiffReviewAnnotation[] {
  const list = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.annotations)
      ? payload.annotations
      : isRecord(payload) && Array.isArray(payload.items)
        ? payload.items
        : null;
  if (list !== null) {
    return list
      .map(parseDiffReviewAnnotation)
      .filter((item): item is DiffReviewAnnotation => item !== null);
  }
  const single = parseDiffReviewAnnotation(
    isRecord(payload) ? (payload.annotation ?? payload) : payload,
  );
  if (single !== null) {
    return [...current.filter((a) => a.id !== single.id), single];
  }
  return current;
}

export function parseReviewAttributionPayload(
  payload: unknown,
  fallbackFilePath?: string,
): readonly DiffLineAttribution[] {
  const defaultFile = isRecord(payload)
    ? asString(payload.file ?? payload.file_path ?? payload.filePath, fallbackFilePath ?? "").trim() ||
      undefined
    : fallbackFilePath;
  const list = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.ranges)
      ? payload.ranges
      : isRecord(payload) && Array.isArray(payload.attribution)
        ? payload.attribution
        : isRecord(payload) && Array.isArray(payload.items)
          ? payload.items
          : [];
  return list
    .map((item) => parseDiffLineAttribution(item, defaultFile))
    .filter((item): item is DiffLineAttribution => item !== null);
}

export function formatBatchedAnnotationsPrompt(
  annotations: readonly DiffReviewAnnotation[],
): string {
  const open = annotations.filter((a) => !a.resolved);
  if (open.length === 0) return "";
  const byFile = new Map<string, DiffReviewAnnotation[]>();
  for (const item of open) {
    const bucket = byFile.get(item.filePath) ?? [];
    bucket.push(item);
    byFile.set(item.filePath, bucket);
  }
  const sections: string[] = [
    `Please address the following ${open.length} diff review comment${open.length === 1 ? "" : "s"}:`,
  ];
  for (const [filePath, items] of byFile) {
    const sorted = [...items].sort((a, b) => a.startLine - b.startLine);
    sections.push(`\n### ${filePath}`);
    for (const item of sorted) {
      const range =
        item.endLine > item.startLine ? `L${item.startLine}-L${item.endLine}` : `L${item.startLine}`;
      sections.push(`- [${range}] ${item.body}`);
      for (const reply of item.replies) {
        sections.push(`  - Reply (${reply.author}): ${reply.body}`);
      }
    }
  }
  return sections.join("\n");
}

export function summarizeAttribution(
  items: readonly DiffLineAttribution[],
  filePath?: string,
): AttributionSummary {
  let aiLines = 0;
  let humanLines = 0;
  for (const item of items) {
    if (filePath && item.filePath !== filePath) continue;
    const count = Math.max(1, item.endLine - item.startLine + 1);
    if (item.source === "ai") aiLines += count;
    else humanLines += count;
  }
  const totalLines = aiLines + humanLines;
  const aiPercent = totalLines === 0 ? 0 : Math.round((aiLines / totalLines) * 100);
  return { aiLines, humanLines, totalLines, aiPercent };
}

// ---- Plugin Catalogs & Theme Studio Sync ----

export interface PluginCatalogSource {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly ref: string;
  readonly updatedAt?: string;
}

export interface PluginCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly kind: "plugin" | "mode" | "theme";
  readonly catalogId?: string;
  readonly version?: string;
  readonly installed: boolean;
}

export interface PluginCatalogsResponse {
  readonly catalogs: readonly PluginCatalogSource[];
  readonly entries: readonly PluginCatalogEntry[];
}

function parseCatalogEntry(raw: unknown, fallbackCatalogId?: string): PluginCatalogEntry | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id).trim();
  if (!id) return null;
  const rawKind = asString(raw.kind ?? raw.type, "plugin").toLowerCase();
  const kind: PluginCatalogEntry["kind"] =
    rawKind === "mode" ? "mode" : rawKind === "theme" ? "theme" : "plugin";
  const catalogId = asString(raw.catalog_id ?? raw.catalogId, fallbackCatalogId ?? "").trim();
  const version = asString(raw.version).trim();
  return {
    id,
    name: asString(raw.name, id),
    description: asString(raw.description),
    kind,
    ...(catalogId ? { catalogId } : {}),
    ...(version ? { version } : {}),
    installed: Boolean(raw.installed),
  };
}

export function parsePluginCatalogsResponse(raw: unknown): PluginCatalogsResponse {
  if (!isRecord(raw)) return { catalogs: [], entries: [] };
  const rawCatalogs = Array.isArray(raw.catalogs) ? raw.catalogs : [];
  const catalogs: PluginCatalogSource[] = [];
  const entries: PluginCatalogEntry[] = [];

  for (const c of rawCatalogs) {
    if (!isRecord(c)) continue;
    const url = asString(c.git_url ?? c.url).trim();
    const id = asString(c.id, url || `catalog-${catalogs.length + 1}`).trim();
    if (!id) continue;
    catalogs.push({
      id,
      name: asString(c.name, id),
      url,
      ref: asString(c.git_ref ?? c.ref, "main"),
      ...(typeof c.updated_at === "string" ? { updatedAt: c.updated_at } : {}),
    });
    if (Array.isArray(c.entries)) {
      for (const e of c.entries) {
        const parsed = parseCatalogEntry(e, id);
        if (parsed) entries.push(parsed);
      }
    }
  }

  const topEntries = Array.isArray(raw.entries)
    ? raw.entries
    : Array.isArray(raw.plugins)
      ? raw.plugins
      : [];
  const seen = new Set(entries.map((e) => e.id));
  for (const e of topEntries) {
    const parsed = parseCatalogEntry(e);
    if (parsed && !seen.has(parsed.id)) {
      seen.add(parsed.id);
      entries.push(parsed);
    }
  }

  return { catalogs, entries };
}

export async function fetchPluginCatalogs(
  connection: MobileServerConnection,
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<PluginCatalogsResponse> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) return { catalogs: [], entries: [] };
  const fetcher = connection.fetchFn ?? defaultFetch;
  const res = await fetcher(`${base}/api/v1/plugins/catalogs`, {
    method: "GET",
    headers: buildFalqAuthHeaders(connection.bearerToken),
  });
  if (!res.ok) return { catalogs: [], entries: [] };
  return parsePluginCatalogsResponse(await res.json());
}

export async function addPluginCatalog(
  connection: MobileServerConnection,
  input: { readonly url: string; readonly ref?: string },
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<boolean> {
  const base = normalizeBase(connection.httpBaseUrl);
  const url = input.url.trim();
  if (!base || !url) return false;
  const fetcher = connection.fetchFn ?? defaultFetch;
  const res = await fetcher(`${base}/api/v1/plugins/catalogs`, {
    method: "POST",
    headers: buildFalqAuthHeaders(connection.bearerToken),
    body: JSON.stringify({
      git_url: url,
      ...(input.ref?.trim() ? { git_ref: input.ref.trim() } : {}),
    }),
  });
  return res.ok;
}

export async function refreshPluginCatalogs(
  connection: MobileServerConnection,
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<boolean> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) return false;
  const fetcher = connection.fetchFn ?? defaultFetch;
  const res = await fetcher(`${base}/api/v1/plugins/catalogs/refresh`, {
    method: "POST",
    headers: buildFalqAuthHeaders(connection.bearerToken),
    body: "{}",
  });
  return res.ok;
}

export async function installCatalogPluginRequest(
  connection: MobileServerConnection,
  input: { readonly id: string; readonly catalogId?: string },
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<boolean> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base || !input.id.trim()) return false;
  const fetcher = connection.fetchFn ?? defaultFetch;
  const res = await fetcher(`${base}/api/v1/plugins/catalogs/install`, {
    method: "POST",
    headers: buildFalqAuthHeaders(connection.bearerToken),
    body: JSON.stringify({
      plugin_id: input.id.trim(),
      ...(input.catalogId ? { catalog_id: input.catalogId } : {}),
    }),
  });
  return res.ok;
}

export async function syncDerivedThemeToServer(
  connection: MobileServerConnection | null,
  input: ThemeStudioSeedInput,
  applyOverlay: (skin: MobileThemeSkin) => void,
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<{
  readonly ok: boolean;
  readonly syncedToServer: boolean;
  readonly derived: DerivedThemePreview;
  readonly skin: MobileThemeSkin;
}> {
  const derived = deriveWcagThemePreview(
    input.surface,
    input.accent,
    input.mode,
    input.surfaceAlt?.trim() || undefined,
  );
  const skin = buildMobileThemeSkinFromDerived(derived, input);
  applyOverlay(skin);
  if (!connection || !normalizeBase(connection.httpBaseUrl)) {
    return { ok: true, syncedToServer: false, derived, skin };
  }
  const base = normalizeBase(connection.httpBaseUrl);
  const fetcher = connection.fetchFn ?? defaultFetch;
  const res = await fetcher(`${base}/api/v1/theme/derive`, {
    method: "POST",
    headers: buildFalqAuthHeaders(connection.bearerToken),
    body: JSON.stringify({
      surface: input.surface,
      accent: input.accent,
      ...(input.surfaceAlt?.trim() ? { surface_alt: input.surfaceAlt.trim() } : {}),
      mode: input.mode,
      ...(input.radius !== undefined ? { radius: input.radius } : {}),
      ...(input.density ? { density: input.density } : {}),
      save: true,
      apply: true,
    }),
  });
  return { ok: true, syncedToServer: res.ok, derived, skin };
}

// ---- OS Banners: Disk Space, Alerts, Directory Recovery, Terminal Access ----

export const DISK_WARN_USED_PCT = 85;
export const DISK_CRITICAL_USED_PCT = 93;
export const DISK_WARN_AVAIL_BYTES = 5_368_709_120;
export const DISK_CRITICAL_AVAIL_BYTES = 1_073_741_824;

export type MobileDiskLevel = "ok" | "warn" | "critical";

export interface MobileDiskSpaceStatus {
  readonly disk_total_bytes: number;
  readonly disk_avail_bytes: number;
  readonly disk_used_pct: number;
  readonly low_disk_space: boolean;
  readonly disk_mount_path?: string;
  readonly level?: MobileDiskLevel;
}

export interface MobileAlertNotice {
  readonly id: string;
  readonly kind: "routine_alert" | "extensions_build_error";
  readonly title: string;
  readonly message: string;
  readonly createdAtMs: number;
}

export interface MobileMissingDirectoryStatus {
  readonly path: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly recoverable?: boolean;
}

export type MobileDirectoryRecoveryAction = "recreate" | "rebind" | "move_to_scratch" | "archive";

export interface RecoverDirectoryPayload {
  readonly action: MobileDirectoryRecoveryAction;
  readonly path: string;
  readonly thread_id?: string;
  readonly project_id?: string;
  readonly new_path?: string;
}

export interface MobileStorageCleanupResult {
  readonly ok: boolean;
  readonly reclaimedBytes?: number;
  readonly error?: string;
}

export interface MobileDirectoryRecoveryResult {
  readonly ok: boolean;
  readonly action: MobileDirectoryRecoveryAction;
  readonly path?: string;
  readonly archived?: boolean;
  readonly error?: string;
}

export interface MobileTerminalAccessInput {
  readonly sessionStateTag: "Initial" | "Waiting" | "Success" | "Failure";
  readonly sessionAuthenticated: boolean;
  readonly sessionGrantsRead: boolean;
  readonly sessionGrantsOperate: boolean;
  readonly connectionPhase: string | null;
  readonly hasPreparedConnection: boolean;
  readonly isFalqTransport: boolean;
  readonly hasBearerAuth: boolean;
}

export interface MobileTerminalAccessResolution {
  readonly checked: boolean;
  readonly failed: boolean;
  readonly isAuthenticated: boolean;
  readonly canRead: boolean;
  readonly canOperate: boolean;
  readonly shouldAutoRetry: boolean;
  readonly showRetryAction: boolean;
}

let latestMobileSystemPressure: MobileDiskSpaceStatus | null = null;
const mobileSystemPressureListeners = new Set<(status: MobileDiskSpaceStatus) => void>();

let mobileAlerts: readonly MobileAlertNotice[] = [];
const mobileAlertsListeners = new Set<(alerts: readonly MobileAlertNotice[]) => void>();

export function getMobileAlerts(): readonly MobileAlertNotice[] {
  return mobileAlerts;
}

export function subscribeMobileAlerts(
  listener: (alerts: readonly MobileAlertNotice[]) => void,
): () => void {
  mobileAlertsListeners.add(listener);
  return () => {
    mobileAlertsListeners.delete(listener);
  };
}

export function dismissMobileAlert(id: string): void {
  mobileAlerts = mobileAlerts.filter((item) => item.id !== id);
  for (const listener of mobileAlertsListeners) listener(mobileAlerts);
}

export function clearMobileAlerts(): void {
  mobileAlerts = [];
  for (const listener of mobileAlertsListeners) listener(mobileAlerts);
}

function pushMobileAlert(notice: Omit<MobileAlertNotice, "id" | "createdAtMs">): MobileAlertNotice {
  const created: MobileAlertNotice = {
    ...notice,
    id: `${notice.kind}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
    createdAtMs: Date.now(),
  };
  mobileAlerts = [...mobileAlerts.slice(-9), created];
  for (const listener of mobileAlertsListeners) listener(mobileAlerts);
  return created;
}

export function applyRoutineAlertEvent(payload: unknown): MobileAlertNotice {
  const rec = isRecord(payload) ? payload : null;
  const title =
    (typeof rec?.title === "string" && rec.title.trim()) ||
    (typeof rec?.routine === "string" && `Routine alert: ${rec.routine.trim()}`) ||
    (typeof rec?.name === "string" && `Routine alert: ${rec.name.trim()}`) ||
    "Routine alert";
  const message =
    (typeof rec?.message === "string" && rec.message.trim()) ||
    (typeof rec?.body === "string" && rec.body.trim()) ||
    (typeof rec?.detail === "string" && rec.detail.trim()) ||
    (typeof payload === "string" && payload.trim()) ||
    "A scheduled routine reported an alert.";
  return pushMobileAlert({ kind: "routine_alert", title, message });
}

export function applyExtensionBuildErrorEvent(payload: unknown): MobileAlertNotice {
  const rec = isRecord(payload) ? payload : null;
  const extId =
    (typeof rec?.extension_id === "string" && rec.extension_id.trim()) ||
    (typeof rec?.ext_id === "string" && rec.ext_id.trim()) ||
    (typeof rec?.id === "string" && rec.id.trim()) ||
    "";
  const title = extId ? `Extension build error (${extId})` : "Extension build error";
  const message =
    (typeof rec?.error === "string" && rec.error.trim()) ||
    (typeof rec?.message === "string" && rec.message.trim()) ||
    (typeof payload === "string" && payload.trim()) ||
    "An extension failed to build on the Falq server.";
  return pushMobileAlert({ kind: "extensions_build_error", title, message });
}

export function getLatestSystemPressure(): MobileDiskSpaceStatus | null {
  return latestMobileSystemPressure;
}

export function subscribeSystemPressure(
  listener: (status: MobileDiskSpaceStatus) => void,
): () => void {
  mobileSystemPressureListeners.add(listener);
  return () => {
    mobileSystemPressureListeners.delete(listener);
  };
}

export function evaluateDiskSpaceLevel(status: {
  readonly disk_total_bytes: number;
  readonly disk_avail_bytes: number;
  readonly disk_used_pct: number;
}): { readonly level: MobileDiskLevel; readonly low_disk_space: boolean } {
  if (status.disk_total_bytes <= 0) return { level: "ok", low_disk_space: false };
  if (
    status.disk_used_pct >= DISK_CRITICAL_USED_PCT ||
    status.disk_avail_bytes < DISK_CRITICAL_AVAIL_BYTES
  ) {
    return { level: "critical", low_disk_space: true };
  }
  if (
    status.disk_used_pct >= DISK_WARN_USED_PCT ||
    status.disk_avail_bytes < DISK_WARN_AVAIL_BYTES
  ) {
    return { level: "warn", low_disk_space: true };
  }
  return { level: "ok", low_disk_space: false };
}

export function applySystemPressureEvent(payload: unknown): MobileDiskSpaceStatus | null {
  if (!isRecord(payload)) return null;
  const total = typeof payload.disk_total_bytes === "number" ? payload.disk_total_bytes : 0;
  const avail = typeof payload.disk_avail_bytes === "number" ? payload.disk_avail_bytes : 0;
  const usedPct = typeof payload.disk_used_pct === "number" ? payload.disk_used_pct : 0;
  const evaluated = evaluateDiskSpaceLevel({
    disk_total_bytes: total,
    disk_avail_bytes: avail,
    disk_used_pct: usedPct,
  });
  const levelRaw = payload.level;
  const level: MobileDiskLevel =
    levelRaw === "critical" || levelRaw === "warn" || levelRaw === "ok"
      ? levelRaw
      : evaluated.level;
  const lowDiskSpace =
    typeof payload.low_disk_space === "boolean" ? payload.low_disk_space : evaluated.low_disk_space;
  const next: MobileDiskSpaceStatus = {
    disk_total_bytes: total,
    disk_avail_bytes: avail,
    disk_used_pct: usedPct,
    low_disk_space: lowDiskSpace,
    level,
    ...(typeof payload.disk_mount_path === "string"
      ? { disk_mount_path: payload.disk_mount_path }
      : {}),
  };
  latestMobileSystemPressure = next;
  for (const listener of mobileSystemPressureListeners) listener(next);
  return next;
}

export function formatMobileBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  const kib = 1024;
  if (bytes >= gib) return `${(bytes / gib).toFixed(1)} GiB`;
  if (bytes >= mib) return `${Math.round(bytes / mib)} MiB`;
  if (bytes >= kib) return `${Math.round(bytes / kib)} KiB`;
  return `${Math.round(bytes)} B`;
}

export function buildRecoverDirectoryPayload(input: {
  readonly action: MobileDirectoryRecoveryAction;
  readonly path: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly newPath?: string | null;
}): RecoverDirectoryPayload {
  const threadId = input.threadId?.trim();
  const projectId = input.projectId?.trim();
  const newPath = input.newPath?.trim();
  return {
    action: input.action,
    path: input.path.trim(),
    ...(threadId ? { thread_id: threadId } : {}),
    ...(projectId ? { project_id: projectId } : {}),
    ...(newPath ? { new_path: newPath } : {}),
  };
}

export function resolveMobileTerminalAccess(
  input: MobileTerminalAccessInput,
): MobileTerminalAccessResolution {
  const isReconnecting =
    input.connectionPhase === "connecting" || input.connectionPhase === "reconnecting";
  const isConnected = input.connectionPhase === "connected";
  const verifiedFalqBearer =
    input.hasPreparedConnection && (input.hasBearerAuth || input.isFalqTransport) && isConnected;

  if (input.sessionStateTag === "Success" && input.sessionAuthenticated) {
    return {
      checked: true,
      failed: false,
      isAuthenticated: true,
      canRead: input.sessionGrantsRead,
      canOperate: input.sessionGrantsOperate,
      shouldAutoRetry: false,
      showRetryAction: !input.sessionGrantsRead && !input.sessionGrantsOperate,
    };
  }
  if (input.sessionStateTag === "Success" && !input.sessionAuthenticated) {
    return {
      checked: true,
      failed: false,
      isAuthenticated: false,
      canRead: false,
      canOperate: false,
      shouldAutoRetry: false,
      showRetryAction: true,
    };
  }
  if (verifiedFalqBearer) {
    return {
      checked: true,
      failed: false,
      isAuthenticated: true,
      canRead: true,
      canOperate: true,
      shouldAutoRetry: false,
      showRetryAction: false,
    };
  }
  if (
    isReconnecting ||
    input.sessionStateTag === "Initial" ||
    input.sessionStateTag === "Waiting"
  ) {
    return {
      checked: false,
      failed: false,
      isAuthenticated: false,
      canRead: false,
      canOperate: false,
      shouldAutoRetry: input.sessionStateTag === "Failure" || isReconnecting,
      showRetryAction: false,
    };
  }
  return {
    checked: true,
    failed: true,
    isAuthenticated: false,
    canRead: false,
    canOperate: false,
    shouldAutoRetry: false,
    showRetryAction: true,
  };
}

export async function requestMobileStorageCleanup(
  connection: MobileServerConnection,
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<MobileStorageCleanupResult> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) return { ok: false, error: "Server URL is not configured." };
  const fetcher = connection.fetchFn ?? defaultFetch;
  try {
    const res = await fetcher(`${base}/api/v1/storage/cleanup`, {
      method: "POST",
      headers: buildFalqAuthHeaders(connection.bearerToken),
      body: JSON.stringify({}),
    });
    const parsed: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const msg =
        isRecord(parsed) && typeof parsed.message === "string"
          ? parsed.message
          : `Storage cleanup failed (${res.status})`;
      return { ok: false, error: msg };
    }
    const reclaimed =
      isRecord(parsed) && typeof parsed.reclaimed_bytes === "number"
        ? parsed.reclaimed_bytes
        : undefined;
    return { ok: true, ...(reclaimed !== undefined ? { reclaimedBytes: reclaimed } : {}) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Storage cleanup request failed",
    };
  }
}

export async function requestMobileRecoverDirectory(
  input: {
    readonly connection: MobileServerConnection;
    readonly action: MobileDirectoryRecoveryAction;
    readonly path: string;
    readonly threadId?: string | null;
    readonly projectId?: string | null;
    readonly newPath?: string | null;
  },
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<MobileDirectoryRecoveryResult> {
  const base = normalizeBase(input.connection.httpBaseUrl);
  if (!base) return { ok: false, action: input.action, error: "Server URL is not configured." };
  const fetcher = input.connection.fetchFn ?? defaultFetch;
  const payload = buildRecoverDirectoryPayload(input);
  try {
    const res = await fetcher(`${base}/api/v1/projects/recover-directory`, {
      method: "POST",
      headers: buildFalqAuthHeaders(input.connection.bearerToken),
      body: JSON.stringify(payload),
    });
    const parsed: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const msg =
        isRecord(parsed) && typeof parsed.message === "string"
          ? parsed.message
          : `Directory recovery failed (${res.status})`;
      return { ok: false, action: input.action, error: msg };
    }
    return {
      ok: true,
      action: input.action,
      ...(isRecord(parsed) && typeof parsed.path === "string" ? { path: parsed.path } : {}),
      ...(isRecord(parsed) && typeof parsed.archived === "boolean"
        ? { archived: parsed.archived }
        : {}),
    };
  } catch (err) {
    return {
      ok: false,
      action: input.action,
      error: err instanceof Error ? err.message : "Directory recovery request failed",
    };
  }
}

// ---- Worktree Checkpoints, Ports & Cross-Host Session Search ----

export type WorktreeStatusKind = "todo" | "in-progress" | "in-review" | "completed";

export interface WorktreeCheckpointRecord {
  readonly id: string;
  readonly workspacePath: string;
  readonly branch?: string;
  readonly status: WorktreeStatusKind;
  readonly summary: string;
  readonly updatedAt?: string;
}

export interface WorktreePortRecord {
  readonly port: number;
  readonly label?: string;
  readonly url: string;
  readonly workspacePath?: string;
  readonly protocol?: string;
}

export interface CrossHostSessionHit {
  readonly id: string;
  readonly threadId: string;
  readonly title: string;
  readonly snippet: string;
  readonly hostId: string;
  readonly hostLabel: string;
  readonly updatedAt?: string;
}

function normalizeWorktreeStatus(raw: unknown): WorktreeStatusKind {
  const value = asString(raw).trim().toLowerCase().replace(/_/g, "-");
  if (value === "in-progress" || value === "in-review" || value === "completed") return value;
  return "todo";
}

export function parseWorktreeCheckpoint(raw: unknown): WorktreeCheckpointRecord | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id ?? raw.checkpoint_id).trim();
  const workspacePath = asString(raw.workspacePath ?? raw.workspace_path ?? raw.cwd).trim();
  if (!id && !workspacePath) return null;
  const branch = asString(raw.branch).trim() || undefined;
  const updatedAt = asString(raw.updatedAt ?? raw.updated_at).trim() || undefined;
  return {
    id: id || workspacePath,
    workspacePath,
    ...(branch ? { branch } : {}),
    status: normalizeWorktreeStatus(raw.status ?? raw.state),
    summary: asString(raw.summary ?? raw.title ?? raw.message, "Checkpoint"),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export function parseWorktreePort(raw: unknown, httpBaseUrl: string): WorktreePortRecord | null {
  if (!isRecord(raw)) return null;
  const port = typeof raw.port === "number" ? raw.port : Number.parseInt(String(raw.port ?? ""), 10);
  if (!Number.isFinite(port) || port <= 0) return null;
  const base = normalizeBase(httpBaseUrl);
  const rawUrl = asString(raw.url ?? raw.preview_url ?? raw.previewUrl).trim();
  const url = rawUrl
    ? /^https?:\/\//i.test(rawUrl)
      ? rawUrl
      : `${base}/${rawUrl.replace(/^\/+/, "")}`
    : `${base}/proxy/${port}/`;
  const label = asString(raw.label ?? raw.name ?? raw.process).trim() || undefined;
  const workspacePath = asString(raw.workspacePath ?? raw.workspace_path ?? raw.cwd).trim() || undefined;
  const protocol = asString(raw.protocol).trim() || undefined;
  return {
    port: Math.trunc(port),
    url,
    ...(label ? { label } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    ...(protocol ? { protocol } : {}),
  };
}

export function reduceWorktreeCheckpointsPayload(
  current: readonly WorktreeCheckpointRecord[],
  payload: unknown,
): readonly WorktreeCheckpointRecord[] {
  const list = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.checkpoints)
      ? payload.checkpoints
      : isRecord(payload) && Array.isArray(payload.items)
        ? payload.items
        : null;
  if (list !== null) {
    return list
      .map(parseWorktreeCheckpoint)
      .filter((item): item is WorktreeCheckpointRecord => item !== null);
  }
  const single = parseWorktreeCheckpoint(
    isRecord(payload) ? (payload.checkpoint ?? payload) : payload,
  );
  if (single !== null) {
    return [...current.filter((item) => item.id !== single.id), single];
  }
  return current;
}

export function parseCrossHostSessionHits(raw: unknown): readonly CrossHostSessionHit[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.matches)
      ? raw.matches
      : isRecord(raw) && Array.isArray(raw.sessions)
        ? raw.sessions
        : isRecord(raw) && Array.isArray(raw.results)
          ? raw.results
          : isRecord(raw) && Array.isArray(raw.hits)
            ? raw.hits
            : [];
  const hits: CrossHostSessionHit[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const threadId = asString(item.threadId ?? item.thread_id ?? item.session_id ?? item.id).trim();
    if (!threadId) continue;
    const hostId = asString(item.hostId ?? item.host_id ?? item.machine_id ?? item.environment_id, "local").trim();
    const hostLabel = asString(item.hostLabel ?? item.host_label ?? item.host ?? item.machine_id, hostId).trim();
    const updatedAt =
      asString(item.updatedAt ?? item.updated_at).trim() ||
      (typeof item.updated_at_ms === "number" && Number.isFinite(item.updated_at_ms) && item.updated_at_ms > 0
        ? new Date(item.updated_at_ms).toISOString()
        : undefined);
    hits.push({
      id: `${hostId}:${threadId}`,
      threadId,
      title: asString(item.title ?? item.name, threadId),
      snippet: asString(item.snippet ?? item.preview ?? item.match ?? item.first_prompt),
      hostId,
      hostLabel,
      ...(updatedAt ? { updatedAt } : {}),
    });
  }
  return hits;
}

export async function searchCrossHostSessions(
  connection: MobileServerConnection,
  query: string,
  limit = 15,
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<readonly CrossHostSessionHit[]> {
  const trimmed = query.trim();
  const base = normalizeBase(connection.httpBaseUrl);
  if (!trimmed || !base) return [];
  const fetcher = connection.fetchFn ?? defaultFetch;
  const params = new URLSearchParams({ q: trimmed, limit: String(limit) });
  const res = await fetcher(`${base}/api/v1/search/sessions?${params.toString()}`, {
    method: "GET",
    headers: buildFalqAuthHeaders(connection.bearerToken),
  });
  if (!res.ok) return [];
  return parseCrossHostSessionHits(await res.json());
}

export async function fetchWorktreeCheckpointsPayload(
  connection: MobileServerConnection,
  workspacePath?: string,
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<unknown | null> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) return null;
  const qs = workspacePath ? `?workspace=${encodeURIComponent(workspacePath)}` : "";
  const fetcher = connection.fetchFn ?? defaultFetch;
  const res = await fetcher(`${base}/api/v1/worktrees/checkpoints${qs}`, {
    method: "GET",
    headers: buildFalqAuthHeaders(connection.bearerToken),
  });
  return res.ok ? res.json() : null;
}

export async function fetchWorktreePortsList(
  connection: MobileServerConnection,
  workspacePath?: string,
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<readonly WorktreePortRecord[]> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) return [];
  const qs = workspacePath ? `?workspace=${encodeURIComponent(workspacePath)}` : "";
  const fetcher = connection.fetchFn ?? defaultFetch;
  const res = await fetcher(`${base}/api/v1/worktrees/ports${qs}`, {
    method: "GET",
    headers: buildFalqAuthHeaders(connection.bearerToken),
  });
  if (!res.ok) return [];
  const json: unknown = await res.json();
  const rawList = Array.isArray(json)
    ? json
    : isRecord(json) && Array.isArray(json.ports)
      ? json.ports
      : [];
  return rawList
    .map((item) => parseWorktreePort(item, base))
    .filter((item): item is WorktreePortRecord => item !== null);
}

export async function fetchReviewAnnotationsPayload(
  connection: MobileServerConnection,
  query: { readonly threadId?: string; readonly filePath?: string } = {},
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<unknown | null> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) return null;
  const params = new URLSearchParams();
  if (query.threadId) params.set("thread_id", query.threadId);
  if (query.filePath) params.set("file_path", query.filePath);
  const qs = params.toString();
  const fetcher = connection.fetchFn ?? defaultFetch;
  const res = await fetcher(`${base}/api/v1/review/annotations${qs ? `?${qs}` : ""}`, {
    method: "GET",
    headers: buildFalqAuthHeaders(connection.bearerToken),
  });
  return res.ok ? res.json() : null;
}

export async function createReviewAnnotationRequest(
  connection: MobileServerConnection,
  input: {
    readonly threadId: string;
    readonly filePath: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly body: string;
  },
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<DiffReviewAnnotation | null> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base || !input.body.trim()) return null;
  const fetcher = connection.fetchFn ?? defaultFetch;
  const res = await fetcher(`${base}/api/v1/review/annotations`, {
    method: "POST",
    headers: buildFalqAuthHeaders(connection.bearerToken),
    body: JSON.stringify({
      thread_id: input.threadId,
      file_path: input.filePath,
      start_line: input.startLine,
      end_line: Math.max(input.startLine, input.endLine),
      body: input.body.trim(),
    }),
  });
  if (!res.ok) return null;
  const json: unknown = await res.json();
  return parseDiffReviewAnnotation(isRecord(json) ? (json.annotation ?? json) : json);
}

export async function patchReviewAnnotationRequest(
  connection: MobileServerConnection,
  id: string,
  body: Record<string, unknown>,
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<boolean> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base || !id) return false;
  const fetcher = connection.fetchFn ?? defaultFetch;
  const res = await fetcher(`${base}/api/v1/review/annotations/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: buildFalqAuthHeaders(connection.bearerToken),
    body: JSON.stringify(body),
  });
  return res.ok;
}

export async function sendReviewAnnotationsBatchRequest(
  connection: MobileServerConnection,
  input: { readonly threadId: string; readonly annotations: readonly DiffReviewAnnotation[] },
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<{ readonly ok: boolean; readonly sentCount: number; readonly prompt: string }> {
  const open = input.annotations.filter((a) => !a.resolved);
  const prompt = formatBatchedAnnotationsPrompt(open);
  if (open.length === 0) return { ok: false, sentCount: 0, prompt: "" };
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) return { ok: false, sentCount: 0, prompt };
  const fetcher = connection.fetchFn ?? defaultFetch;
  const res = await fetcher(`${base}/api/v1/review/annotations/send-batch`, {
    method: "POST",
    headers: buildFalqAuthHeaders(connection.bearerToken),
    body: JSON.stringify({
      thread_id: input.threadId,
      annotation_ids: open.map((a) => a.id),
      prompt,
    }),
  });
  return { ok: res.ok, sentCount: res.ok ? open.length : 0, prompt };
}

export async function fetchReviewAttributionPayload(
  connection: MobileServerConnection,
  query: { readonly file?: string; readonly filePath?: string; readonly worktree?: string } = {},
  defaultFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<{ readonly json: unknown; readonly file?: string } | null> {
  const base = normalizeBase(connection.httpBaseUrl);
  if (!base) return null;
  const params = new URLSearchParams();
  const file = (query.file ?? query.filePath)?.trim();
  const worktree = query.worktree?.trim();
  if (file) params.set("file", file);
  if (worktree) params.set("worktree", worktree);
  const qs = params.toString();
  const fetcher = connection.fetchFn ?? defaultFetch;
  const res = await fetcher(`${base}/api/v1/review/attribution${qs ? `?${qs}` : ""}`, {
    method: "GET",
    headers: buildFalqAuthHeaders(connection.bearerToken),
  });
  if (!res.ok) return null;
  return { json: await res.json(), ...(file ? { file } : {}) };
}
