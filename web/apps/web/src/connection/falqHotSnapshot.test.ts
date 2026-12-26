import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import indexHtml from "../../index.html?raw";
import {
  clearHotSnapshot,
  consumeFalqPreload,
  falqTokenHash,
  flushHotSnapshot,
  HOT_SNAPSHOT_MAX_AGE_MS,
  HOT_SNAPSHOT_MAX_BYTES,
  HOT_SNAPSHOT_STORAGE_KEY,
  readHotSnapshot,
  readServerInlinedBoot,
  saveHotSnapshot,
  saveHotSnapshotExtensions,
  SERVER_INLINED_BOOT_ELEMENT_ID,
} from "./falqHotSnapshot";

const ORIGIN = "https://falq.test";
const owner = { httpBaseUrl: `${ORIGIN}/`, environmentId: "env-1" };
const readOwner = () => owner;

class MemoryStorage {
  readonly values = new Map<string, string>();
  readonly getItem = (key: string) => this.values.get(key) ?? null;
  readonly setItem = (key: string, value: string) => void this.values.set(key, value);
  readonly removeItem = (key: string) => void this.values.delete(key);
}

let local: MemoryStorage;
let page: EventTarget & Record<string, unknown>;
beforeEach(() => {
  vi.useFakeTimers();
  local = new MemoryStorage();
  const globals: Record<string, unknown> = { localStorage: local };
  page = Object.assign(new EventTarget(), globals);
  vi.stubGlobal("window", page);
});
afterEach(() => {
  clearHotSnapshot();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const extensions = {
  epoch: 1,
  token_pins: {},
  keybindings: {},
  extensions: [
    { id: "notes", hash: "abc", enabled: true, has_css: true },
    { id: "tiling", hash: "def", enabled: true, has_css: false },
    { id: "../evil", hash: "abc", enabled: true },
    { id: "off", hash: "abc", enabled: false },
  ],
};

describe("the hot snapshot", () => {
  it("writes once, after a moment, and keeps what a later patch leaves out", () => {
    saveHotSnapshot(readOwner, { threads: [{ id: "a" }] });
    saveHotSnapshotExtensions(readOwner, extensions);
    expect(readHotSnapshot(owner)).toBeNull();
    vi.runAllTimers();
    saveHotSnapshot(readOwner, { sequence: 7 });
    vi.runAllTimers();
    expect(readHotSnapshot(owner)).toMatchObject({
      threads: [{ id: "a" }],
      sequence: 7,
      extensions,
    });
  });

  it("belongs to one server, and expires", () => {
    saveHotSnapshot(readOwner, { sequence: 1 });
    flushHotSnapshot();
    expect(readHotSnapshot({ ...owner, httpBaseUrl: ORIGIN })).not.toBeNull();
    expect(readHotSnapshot({ ...owner, httpBaseUrl: "https://other.test" })).toBeNull();
    expect(readHotSnapshot({ ...owner, environmentId: "env-2" })).toBeNull();
    expect(readHotSnapshot(owner, Date.now() + HOT_SNAPSHOT_MAX_AGE_MS + 1)).toBeNull();
    expect(readHotSnapshot(owner, Date.now() - 1)).toBeNull();
  });

  it.each(["", "{", "[]", '{"v":2}', '{"v":1}'])("reads %j as none", (raw) => {
    local.setItem(HOT_SNAPSHOT_STORAGE_KEY, raw);
    expect(readHotSnapshot(owner)).toBeNull();
  });

  it("stays within its bytes by dropping whole rows, the oldest messages first", () => {
    const items = Array.from({ length: 30 }, (_, seq) => ({ seq, text: "ü".repeat(5_000) }));
    saveHotSnapshot(readOwner, {
      threads: Array.from({ length: 60 }, (_, id) => ({ id })),
      activeThread: { threadId: "a", snapshot: { items, has_more: false, oldest_seq: 0 } },
      extensions,
    });
    flushHotSnapshot();
    const raw = local.getItem(HOT_SNAPSHOT_STORAGE_KEY) ?? "";
    expect(new TextEncoder().encode(raw).byteLength).toBeLessThanOrEqual(HOT_SNAPSHOT_MAX_BYTES);
    const saved = readHotSnapshot(owner);
    expect(saved?.threads).toHaveLength(40);
    expect(saved?.extensions).toEqual(extensions);
    expect(saved?.activeThread?.snapshot).toEqual({
      items: items.slice(-6),
      has_more: true,
      oldest_seq: 24,
    });
  });

  it("preserves deferred_turns for kept turns when trimming activeThread items", () => {
    const items = Array.from({ length: 30 }, (_, seq) => ({
      seq,
      turn_id: seq < 20 ? "turn:old" : "turn:kept",
      text: "x".repeat(100),
    }));
    const deferredKept = {
      turn_id: "turn:kept",
      first_seq: 21,
      last_seq: 28,
      tool_count: 4,
      thinking_count: 1,
      started_at: 1000,
      ended_at: 5000,
    };
    const deferredOld = {
      turn_id: "turn:old",
      first_seq: 1,
      last_seq: 10,
      tool_count: 2,
      thinking_count: 0,
      started_at: 100,
      ended_at: 500,
    };
    saveHotSnapshot(readOwner, {
      activeThread: {
        threadId: "a",
        snapshot: {
          items,
          deferred_turns: [deferredOld, deferredKept],
          has_more: false,
          oldest_seq: 0,
        },
      },
    });
    flushHotSnapshot();
    const saved = readHotSnapshot(owner);
    expect(saved?.activeThread?.snapshot).toEqual({
      items: items.slice(-25),
      deferred_turns: [deferredOld, deferredKept],
      has_more: true,
      oldest_seq: 5,
    });
  });

  it("is written when the page is left, and gone once cleared", () => {
    saveHotSnapshot(readOwner, { sequence: 1 });
    page.dispatchEvent(new Event("pagehide"));
    expect(readHotSnapshot(owner)?.sequence).toBe(1);
    saveHotSnapshot(readOwner, { sequence: 2 });
    clearHotSnapshot();
    vi.runAllTimers();
    expect(local.values.size).toBe(0);
  });

  it("reads <script id='__FALQ_BOOT__'> once, strips the DOM node, and validates owner", () => {
    let removed = false;
    const scriptNode = {
      textContent: JSON.stringify({
        epoch: "ep-inline",
        sequence: 19,
        environment_id: "env-1",
        origin: ORIGIN,
        projects: [{ id: "p1" }],
        threads: [{ id: "t1" }],
      }),
      remove: () => {
        removed = true;
      },
    };
    vi.stubGlobal("document", {
      getElementById: (id: string) =>
        id === SERVER_INLINED_BOOT_ELEMENT_ID && !removed ? scriptNode : null,
    });

    const boot = readServerInlinedBoot(owner);
    expect(removed).toBe(true);
    expect(boot?.epoch).toBe("ep-inline");
    expect(boot?.sequence).toBe(19);
    expect(boot?.projects).toEqual([{ id: "p1" }]);
    // Cached after DOM node removal, still enforces owner check:
    expect(readServerInlinedBoot({ httpBaseUrl: ORIGIN, environmentId: "env-1" })?.epoch).toBe(
      "ep-inline",
    );
    expect(readServerInlinedBoot({ httpBaseUrl: "https://other.test", environmentId: "env-1" })).toBeNull();
    expect(readServerInlinedBoot({ httpBaseUrl: ORIGIN, environmentId: "env-2" })).toBeNull();

    // Malformed JSON degrades cleanly to null:
    let badRemoved = false;
    vi.stubGlobal("document", {
      getElementById: (id: string) =>
        id === SERVER_INLINED_BOOT_ELEMENT_ID && !badRemoved
          ? {
              textContent: "{not-json",
              remove: () => {
                badRemoved = true;
              },
            }
          : null,
    });
    expect(readServerInlinedBoot(owner)).toBeNull();
    expect(badRemoved).toBe(true);
  });
});

const headScript = Array.from(
  indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g),
  ([, code]) => code,
).find((code) => code?.includes("__falqPreload"));

/** Runs the script of `index.html` in a page at `path`, and returns what it asked for and added. */
function runHeadScript(
  path: string,
  reply: () => Response = () => Response.json({ hi: 1 }),
  options?: { readonly inlinedBoot?: boolean },
) {
  const session = new MemoryStorage();
  const links: Array<Record<string, unknown>> = [];
  const fetched = vi.fn(async (_path: string, _init: RequestInit) => reply());
  vi.stubGlobal("location", new URL(path, ORIGIN));
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("sessionStorage", session);
  vi.stubGlobal("fetch", fetched);
  vi.stubGlobal("document", {
    getElementById: (id: string) =>
      options?.inlinedBoot === true && id === SERVER_INLINED_BOOT_ELEMENT_ID ? {} : null,
    createElement: () => ({}),
    head: { append: (link: Record<string, unknown>) => links.push(link) },
  });
  // oxlint-disable-next-line typescript/no-implied-eval -- index.html is this repository's own
  new Function(headScript ?? "throw new Error('index.html has no preload script')")();
  return { session, links, fetched, paths: fetched.mock.calls.map(([asked]) => asked) };
}

describe("the preload script in index.html", () => {
  const signIn = (token = "secret-key") => local.setItem("falq:access-key", JSON.stringify(token));

  it("asks for the bootstrap, the thread and the extensions when __FALQ_BOOT__ is absent", async () => {
    signIn();
    const { paths, fetched, session } = runHeadScript("/env-1/thread%201");
    expect(paths).toEqual([
      "/api/v1/bootstrap",
      "/api/v1/threads/thread%201/snapshot",
      "/api/v1/extensions",
    ]);
    expect(fetched.mock.calls[0]?.[1]).toMatchObject({
      headers: { authorization: "Bearer secret-key" },
      credentials: "same-origin",
    });
    expect(consumeFalqPreload("/api/v1/bootstrap", "another key")).toBeNull();
    expect(await consumeFalqPreload("/api/v1/bootstrap", "secret-key")).toEqual({
      status: 200,
      ok: true,
      json: { hi: 1 },
    });
    expect(consumeFalqPreload("/api/v1/bootstrap", "secret-key")).toBeNull();
    vi.advanceTimersByTime(15_001);
    expect(consumeFalqPreload("/api/v1/extensions", "secret-key")).toBeNull();
    expect(session.getItem("falq:cookie-minted")).toBe("1");
    expect(JSON.stringify(page.__falqPreload)).not.toContain("secret-key");
    expect(page.__falqPreload).toMatchObject({ tokenHash: falqTokenHash("secret-key") });
  });

  it("skips /bootstrap and /extensions when Blood inlined __FALQ_BOOT__, while still preloading the active thread", () => {
    signIn();
    const { paths } = runHeadScript("/env-1/thread%201", undefined, { inlinedBoot: true });
    expect(paths).toEqual(["/api/v1/threads/thread%201/snapshot"]);
    expect(runHeadScript("/", undefined, { inlinedBoot: true }).paths).toEqual([]);
  });

  it.each(["/draft/x", "/p/board", "/app/ide", "/settings/general", "/", "/other-env/t1"])(
    "asks for no thread at %s",
    (path) => {
      signIn();
      local.setItem(
        "falq:primary-descriptor",
        JSON.stringify({ httpBaseUrl: `${ORIGIN}/`, environmentId: "env-1", label: "box" }),
      );
      expect(runHeadScript(path).paths).toEqual(["/api/v1/bootstrap", "/api/v1/extensions"]);
    },
  );

  it("asks for nothing without a key unless __FALQ_BOOT__ is present, and never on /pair", () => {
    expect(runHeadScript("/").paths).toEqual([]);
    expect(page.__falqPreload).toBeUndefined();
    expect(runHeadScript("/env-1/t1", undefined, { inlinedBoot: true }).paths).toEqual([
      "/api/v1/threads/t1/snapshot",
    ]);
    expect(runHeadScript("/pair", undefined, { inlinedBoot: true }).paths).toEqual([]);
  });

  it("skips extensions in safe mode", () => {
    signIn();
    const safe = runHeadScript("/?safe=1");
    expect(safe.links).toEqual([]);
    expect(safe.paths).toEqual(["/api/v1/bootstrap"]);
  });

  it("forgets the saved descriptor of a server that is another one now", async () => {
    signIn();
    const save = () =>
      local.setItem(
        "falq:primary-descriptor",
        JSON.stringify({ httpBaseUrl: `${ORIGIN}/`, environmentId: "env-1", label: "box" }),
      );
    save();
    runHeadScript("/", () => Response.json({ environment_id: "env-1", hostname: "box" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(local.getItem("falq:primary-descriptor")).not.toBeNull();
    runHeadScript("/", () => Response.json({ environment_id: "env-2", hostname: "box" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(local.getItem("falq:primary-descriptor")).toBeNull();
  });

  it("survives damaged storage", () => {
    signIn();
    local.setItem(HOT_SNAPSHOT_STORAGE_KEY, "{");
    local.setItem("falq:primary-descriptor", "nope");
    expect(runHeadScript("/").paths).toHaveLength(2);
  });
});
