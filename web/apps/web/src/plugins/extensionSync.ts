import type { ExtensionCapability } from "@falq/sdk";

import { onExtensionEvent } from "./extensionEvents";
import { type KeybindingRule, parseUserKeybindings } from "./keybindingEngine";
import type { UiExtensionDescriptor } from "./loader";
import type { PluginRuntime } from "./runtime";
import { applyTheme, type FalqTheme, parseThemeFile } from "./themes";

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
    const hash = text(entry.bundle_hash) ?? text(entry.last_good_hash);
    // A theme alone is built too, but has no code to import.
    if (hash === null || (isRecord(entry.theme) && !caps.some((cap) => cap.startsWith("ui_")))) {
      continue;
    }
    extensions.push({
      id,
      hash,
      caps,
      ...(entry.has_css === true ? { hasStyle: true } : {}),
      requires: texts(entry.requires),
      provides: texts(entry.provides),
      ...(priority === undefined ? {} : { priority }),
    });
  }
  return { extensions, theme: theme?.theme ?? null, ...user };
}

export interface ExtensionSyncOptions {
  readonly runtime: PluginRuntime;
  /** Turns a server path into the address to ask. */
  readonly url: (path: string) => string;
  readonly readToken: () => Promise<string | null>;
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  let force = false;
  let latest = 0;

  // Bundles and stylesheets load without headers of ours, so the server needs its cookie for them.
  const signIn = async (token: string | null) => {
    if (signedIn || token === null) return;
    await fetch(url("/api/v1/auth/session"), {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      credentials: "same-origin",
    })
      .then((response) => {
        signedIn = response.ok;
      })
      .catch(() => {});
  };

  /** Null when the server gave no usable answer, which is not the same as having no extensions. */
  const read = async (): Promise<ExtensionListing | null> => {
    try {
      const token = await readToken();
      const response = await fetch(url("/api/v1/extensions"), {
        headers: {
          accept: "application/json",
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        },
        credentials: "same-origin",
      });
      if (response.status === 404) return EMPTY_LISTING;
      if (!response.ok) return null;
      const listing = readExtensionListing(await response.json());
      if (listing.extensions.length > 0) await signIn(token);
      return listing;
    } catch {
      return null;
    }
  };

  const refresh = async () => {
    const run = ++latest;
    const forced = force;
    force = false;
    const listing = await read();
    // An older answer must not undo a newer one.
    if (stopped || run !== latest) {
      force ||= forced;
      return;
    }
    if (listing !== null) {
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
        await runtime.loader.apply(listing.extensions);
      }
    }
    if (!stopped) onSettled?.();
  };

  const stopEvents = onExtensionEvent(({ name, data }) => {
    // Extensions that show marks or stored values read them again when these change.
    if (name !== "reconnected") runtime.topics.publish(name, data);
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
