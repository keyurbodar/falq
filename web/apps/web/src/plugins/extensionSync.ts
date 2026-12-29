import type { ExtensionCapability } from "@falq/sdk";

import { toastManager } from "~/components/ui/toast";
import { consumeFalqPreload, type FalqHotSnapshotExtensions } from "~/connection/falqHotSnapshot";

import { navigateAppPath } from "./coreCommands";
import { onExtensionEvent } from "./extensionEvents";
import { type KeybindingRule, parseUserKeybindings } from "./keybindingEngine";
import type { UiExtensionDescriptor } from "./loader";
import type { PluginRuntime } from "./runtime";
import { applyTheme, applyThemeAppearance, type FalqTheme, parseThemeFile } from "./themes";

const REFRESH_DELAY_MS = 150;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;
const texts = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const CAPABILITIES: ReadonlySet<string> = new Set<ExtensionCapability>([
  "kv",
  "hooks",
  "commands",
  "vault",
  "http",
  "ui_slots",
  "ui_replace",
]);

/** The server lists what is granted either by name or as `{ kv: true, ... }`. */
function readCaps(value: unknown): readonly ExtensionCapability[] {
  const granted = isRecord(value)
    ? Object.keys(value).filter((name) => value[name] === true)
    : texts(value);
  return granted.filter((name): name is ExtensionCapability => CAPABILITIES.has(name));
}

export interface ExtensionListing {
  readonly extensions: readonly UiExtensionDescriptor[];
  readonly theme: FalqTheme | null;
  /** `[ui.tokens]`: the extension the user picked for a surface. */
  readonly tokenPins: Readonly<Record<string, string>>;
  /** `[ui.keybindings]`: the user's own keys. */
  readonly keybindings: readonly KeybindingRule[];
}

export const EMPTY_LISTING: ExtensionListing = {
  extensions: [],
  theme: null,
  tokenPins: {},
  keybindings: [],
};

function readTokenPins(value: unknown): Readonly<Record<string, string>> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "",
    ),
  );
}

/** One key at a time, so a line that cannot be read costs only itself. */
function readKeybindings(value: unknown): readonly KeybindingRule[] {
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([keys, target]) => {
    try {
      return parseUserKeybindings({ [keys]: target });
    } catch (error) {
      console.warn(`The keybinding "${keys}" could not be used:`, error);
      return [];
    }
  });
}

/**
 * Reads `GET /api/v1/extensions`. Entries that are off, quarantined, without a UI bundle or
 * malformed are left out: one bad extension must not take the others with it.
 */
export function readExtensionListing(body: unknown): ExtensionListing {
  const entries = Array.isArray(body) ? body : isRecord(body) ? body.extensions : null;
  const user = isRecord(body)
    ? {
        tokenPins: readTokenPins(body.token_pins),
        keybindings: readKeybindings(body.keybindings),
      }
    : { tokenPins: {}, keybindings: [] };
  if (!Array.isArray(entries)) return { ...EMPTY_LISTING, ...user };
  const extensions: UiExtensionDescriptor[] = [];
  let theme: { readonly priority: number; readonly theme: FalqTheme } | null = null;
  for (const entry of entries as readonly unknown[]) {
    if (!isRecord(entry) || entry.enabled !== true) continue;
    const id = text(entry.id);
    const lifecycle = text(entry.lifecycle_state)?.toLowerCase();
    if (id === null || lifecycle === "quarantined" || lifecycle === "disabled") continue;
    const priority =
      typeof entry.priority === "number" && Number.isFinite(entry.priority)
        ? entry.priority
        : undefined;
    const caps = readCaps(entry.caps);
    if (isRecord(entry.theme) && (theme === null || (priority ?? 0) > theme.priority)) {
      try {
        theme = { priority: priority ?? 0, theme: parseThemeFile(entry.theme, id).theme };
      } catch (error) {
        console.warn(`The theme of extension "${id}" could not be used:`, error);
      }
    }
    const hash = text(entry.bundle_hash) ?? text(entry.last_good_hash) ?? text(entry.hash);
    // A theme alone is built too, but has no code to import.
    if (hash === null || (isRecord(entry.theme) && !caps.some((cap) => cap.startsWith("ui_")))) {
      continue;
    }
    const rawScope = text(entry.trust_scope) ?? text(entry.source);
    const trustScope = rawScope === "workspace" ? "workspace" : "user";
    extensions.push({
      id,
      hash,
      caps,
      ...(entry.has_css === true ? { hasStyle: true } : {}),
      requires: texts(entry.requires),
      provides: texts(entry.provides),
      ...(priority === undefined ? {} : { priority }),
      trustScope,
    });
  }
  return { extensions, theme: theme?.theme ?? null, ...user };
}

/** What the next visit needs to preload the same bundles, as `index.html` reads it. */
export function toHotSnapshotExtensions(
  body: unknown,
  { extensions, tokenPins }: ExtensionListing,
): FalqHotSnapshotExtensions {
  return {
    epoch: isRecord(body) && typeof body.epoch === "number" ? body.epoch : 0,
    token_pins: tokenPins,
    keybindings: isRecord(body) && isRecord(body.keybindings) ? body.keybindings : {},
    extensions: extensions.map(({ id, hash, caps, hasStyle, priority }) => ({
      id,
      hash,
      bundle_hash: hash,
      caps,
      enabled: true,
      has_css: hasStyle === true,
      ...(priority === undefined ? {} : { priority }),
    })),
  };
}

// Set once this tab's server has handed out its session cookie, which scripts cannot see.
// index.html sets it too, when the bootstrap it asked for arrives.
const COOKIE_MINTED_KEY = "falq:cookie-minted";

function isCookieMinted(): boolean {
  try {
    return sessionStorage.getItem(COOKIE_MINTED_KEY) === "1";
  } catch {
    return false;
  }
}

function markCookieMinted(): void {
  try {
    sessionStorage.setItem(COOKIE_MINTED_KEY, "1");
  } catch {
    // Asking for the cookie once more per page is all this saves.
  }
}

export interface ExtensionSyncOptions {
  readonly runtime: PluginRuntime;
  /** Turns a server path into the address to ask. */
  readonly url: (path: string) => string;
  readonly readToken: () => Promise<string | null>;
  /** The listing the app's own bootstrap brought along, if it did. */
  readonly readBootstrapListing?: () => unknown;
  /** Called with each listing the server gave, for the next visit to preload. */
  readonly onListing?: (listing: FalqHotSnapshotExtensions) => void;
  /** Called after each round, whether or not it found anything. */
  readonly onSettled?: () => void;
}

/**
 * Loads the extensions the server has enabled, and follows it from then on. A server without
 * extensions, or one that cannot be reached, changes nothing and says nothing.
 */
export function startExtensionSync({
  runtime,
  url,
  readToken,
  readBootstrapListing,
  onListing,
  onSettled,
}: ExtensionSyncOptions): () => void {
  if (runtime.loader.safeMode) {
    onSettled?.();
    return () => {};
  }
  let stopped = false;
  let applied = "";
  let pins = "{}";
  let keys = "[]";
  let themed = false;
  let signedIn = false;
  let first = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let force = false;
  let latest = 0;

  // Bundles and stylesheets load without headers of ours, so the server needs its cookie for them.
  const signIn = async (token: string | null): Promise<boolean> => {
    if (token === null) return false;
    try {
      const { ok } = await fetch(url("/api/v1/auth/session"), {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        credentials: "same-origin",
      });
      if (ok) {
        signedIn = true;
        markCookieMinted();
      }
      return ok;
    } catch {
      return false;
    }
  };

  const ask = async (token: string | null) => {
    const path = "/api/v1/extensions";
    if (first) {
      first = false;
      if (new URL(url(path), location.href).origin === location.origin) {
        const preloaded = await consumeFalqPreload(path, token)?.catch(() => null);
        if (preloaded?.ok) return preloaded;
      }
      const listing = readBootstrapListing?.();
      if (isRecord(listing) && Array.isArray(listing.extensions)) {
        return { ok: true, status: 200, json: listing };
      }
    }
    const response = await fetch(url(path), {
      headers: {
        accept: "application/json",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      credentials: "same-origin",
    });
    return {
      ok: response.ok,
      status: response.status,
      json: response.ok ? ((await response.json()) as unknown) : null,
    };
  };

  /** Null when the server gave no usable answer, which is not the same as having no extensions. */
  const read = async () => {
    try {
      const token = await readToken();
      // Beside the listing, not after it: the bundles need both.
      const cookie = signedIn || isCookieMinted() ? null : signIn(token);
      const { ok, status, json } = await ask(token);
      if (status === 404) return { listing: EMPTY_LISTING, body: null, token };
      if (!ok) return null;
      const listing = readExtensionListing(json);
      if (listing.extensions.length > 0) await cookie;
      return { listing, body: json, token };
    } catch {
      return null;
    }
  };

  const refresh = async () => {
    const run = ++latest;
    const forced = force;
    force = false;
    const answer = await read();
    // An older answer must not undo a newer one.
    if (stopped || run !== latest) {
      force ||= forced;
      return;
    }
    if (answer !== null) {
      const { listing, body, token } = answer;
      onListing?.(toHotSnapshotExtensions(body, listing));
      const fingerprint = JSON.stringify(listing);
      if (forced || fingerprint !== applied) {
        applied = fingerprint;
        if (listing.theme !== null || themed) applyTheme(listing.theme);
        themed = listing.theme !== null;
        // Before the extensions, so a surface is never drawn by one the user did not pick.
        const nextPins = JSON.stringify(listing.tokenPins);
        if (nextPins !== pins) runtime.registry.setTokenPins(listing.tokenPins);
        pins = nextPins;
        const nextKeys = JSON.stringify(listing.keybindings);
        if (nextKeys !== keys) runtime.keybindings.manager.setUserOverrides(listing.keybindings);
        keys = nextKeys;
        // The cookie can be gone though this tab once got it.
        let restored: Promise<boolean> | undefined;
        await runtime.loader.apply(listing.extensions, () => (restored ??= signIn(token)));
      }
    }
    if (!stopped) onSettled?.();
  };

  const stopEvents = onExtensionEvent(({ name, data }) => {
    // Extensions that show marks, panels, or stored values read them again when these change.
    if (name !== "reconnected") runtime.topics.publish(name, data);

    if (name === "theme_updated") {
      const rec = isRecord(data) ? data : null;
      const themeId =
        text(rec?.theme) ??
        text(rec?.theme_id) ??
        text(rec?.themeId) ??
        text(rec?.active_theme) ??
        "";
      const appearance =
        text(rec?.appearance) ?? text(rec?.mode) ?? text(rec?.color_scheme) ?? undefined;
      if (appearance !== undefined && typeof document !== "undefined") {
        applyThemeAppearance(appearance);
      }
      if (rec && (isRecord(rec.light) || isRecord(rec.dark))) {
        try {
          const parsed = parseThemeFile(rec, themeId || "live-theme");
          applyTheme(parsed.theme);
          themed = true;
        } catch {
          // Fall through to full extension listing refresh below.
        }
      } else if (themeId === "" || themeId === "default") {
        applyTheme(null);
        themed = false;
      }
      force = true;
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), REFRESH_DELAY_MS);
      return;
    }

    if (name === "mode_open") {
      const rec = isRecord(data) ? data : null;
      const modeId = text(rec?.mode_id) ?? text(rec?.modeId) ?? text(rec?.id) ?? "";
      const rawPath = text(rec?.path);
      const targetPath =
        rawPath && rawPath.startsWith("/")
          ? rawPath
          : modeId
            ? `/app/${encodeURIComponent(modeId)}`
            : null;
      if (targetPath !== null) {
        navigateAppPath(targetPath);
      }
      if (typeof globalThis.window !== "undefined") {
        globalThis.window.dispatchEvent(
          new CustomEvent("falq:mode-open", {
            detail: { modeId, path: targetPath, data },
          }),
        );
      }
      return;
    }

    if (name === "system_pressure_updated") {
      if (typeof globalThis.window !== "undefined") {
        globalThis.window.dispatchEvent(
          new CustomEvent("falq:system-pressure", { detail: data }),
        );
      }
      return;
    }

    if (name === "routine_alert") {
      const rec = isRecord(data) ? data : null;
      const title = text(rec?.title) ?? "Routine alert";
      const description = text(rec?.message) ?? text(rec?.body) ?? undefined;
      const rawSeverity = text(rec?.severity)?.toLowerCase();
      const type =
        rawSeverity === "error" || rawSeverity === "critical"
          ? "error"
          : rawSeverity === "warning" || rawSeverity === "warn"
            ? "warning"
            : rawSeverity === "success"
              ? "success"
              : "info";
      toastManager.add({
        type,
        title,
        ...(description !== undefined ? { description } : {}),
      });
      if (typeof globalThis.window !== "undefined") {
        globalThis.window.dispatchEvent(new CustomEvent("falq:routine-alert", { detail: data }));
      }
      return;
    }

    if (name === "extensions_build_error") {
      const rec = isRecord(data) ? data : null;
      const extId = text(rec?.ext_id) ?? text(rec?.extId) ?? text(rec?.id);
      const message = text(rec?.message) ?? text(rec?.error) ?? "Extension build failed";
      toastManager.add({
        type: "error",
        title: extId ? `Extension build error (${extId})` : "Extension build error",
        description: message,
      });
      if (typeof globalThis.window !== "undefined") {
        globalThis.window.dispatchEvent(
          new CustomEvent("falq:extensions-build-error", { detail: data }),
        );
      }
      return;
    }

    if (name === "ext_push_notice") {
      const rec = isRecord(data) ? data : null;
      const title = text(rec?.title) ?? "Extension notice";
      const description = text(rec?.message) ?? text(rec?.body) ?? undefined;
      toastManager.add({
        type: "info",
        title,
        ...(description !== undefined ? { description } : {}),
      });
      if (typeof globalThis.window !== "undefined") {
        globalThis.window.dispatchEvent(
          new CustomEvent("falq:ext-push-notice", { detail: data }),
        );
      }
      return;
    }

    if (name !== "extensions_reloaded" && name !== "reconnected") return;
    force ||= name === "extensions_reloaded";
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(), REFRESH_DELAY_MS);
  });
  void refresh();
  return () => {
    stopped = true;
    clearTimeout(timer);
    stopEvents();
  };
}
