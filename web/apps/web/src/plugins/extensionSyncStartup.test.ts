import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { FalqHotSnapshotExtensions } from "~/connection/falqHotSnapshot";
import { startExtensionSync } from "./extensionSync";
import type { PluginRuntime } from "./runtime";

const body = {
  epoch: 4,
  token_pins: { "chat.composer": "board" },
  keybindings: { "g n": "core:thread.next" },
  extensions: [{ id: "board", enabled: true, bundle_hash: "abc", has_css: true, caps: ["kv"] }],
};

const session = new Map<string, string>();
const asked: string[] = [];
let refuseSession = false;
beforeEach(() => {
  session.clear();
  asked.length = 0;
  refuseSession = false;
  vi.stubGlobal("window", {});
  vi.stubGlobal("location", new URL("https://falq.test/"));
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => session.get(key) ?? null,
    setItem: (key: string, value: string) => void session.set(key, value),
  });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    asked.push(`${init.method ?? "GET"} ${url}`);
    return url.endsWith("/session")
      ? new Response(null, { status: refuseSession ? 401 : 200 })
      : Response.json(body);
  });
});
afterEach(() => void vi.unstubAllGlobals());

/** Runs one round, and says what the loader was given. */
async function sync(
  options: Partial<Parameters<typeof startExtensionSync>[0]> = {},
  apply: PluginRuntime["loader"]["apply"] = async () => {},
) {
  const loaded = vi.fn(apply);
  const onListing = vi.fn((_listing: FalqHotSnapshotExtensions) => {});
  await new Promise<void>((resolve) => {
    const stop = startExtensionSync({
      runtime: {
        loader: { safeMode: false, apply: loaded },
        registry: { setTokenPins: () => {} },
        keybindings: { manager: { setUserOverrides: () => {} } },
      } as unknown as PluginRuntime,
      url: (path) => path,
      readToken: async () => "key",
      onListing,
      onSettled: resolve,
      ...options,
    });
    void Promise.resolve().then(() => stop);
  });
  return { loaded, onListing };
}

const GET = "GET /api/v1/extensions";
const POST = "POST /api/v1/auth/session";

it("asks for the cookie beside the listing, and only once in a tab", async () => {
  await sync();
  expect(asked.toSorted()).toEqual([GET, POST]);
  asked.length = 0;
  await sync();
  expect(asked).toEqual([GET]);
});

it("takes the listing index.html asked for, or the bootstrap's, before asking again", async () => {
  session.set("falq:cookie-minted", "1");
  const reply = { promise: Promise.resolve({ ok: true, status: 200, json: body }) };
  vi.stubGlobal("window", { __falqPreload: { consume: () => reply } });
  expect((await sync()).loaded.mock.calls[0]?.[0]).toMatchObject([{ id: "board", hash: "abc" }]);
  vi.stubGlobal("window", {});
  expect((await sync({ readBootstrapListing: () => body })).loaded).toHaveBeenCalledOnce();
  expect(asked).toEqual([]);
});

it("asks itself when the preload was refused or belongs to another server", async () => {
  session.set("falq:cookie-minted", "1");
  const consume = vi.fn(() => ({ promise: Promise.resolve({ ok: false, status: 401, json: 0 }) }));
  vi.stubGlobal("window", { __falqPreload: { consume } });
  await sync();
  await sync({ url: (path) => `https://other.test${path}` });
  expect(consume).toHaveBeenCalledOnce();
  expect(asked).toEqual([GET, "GET https://other.test/api/v1/extensions"]);
});

it("renews the cookie when a bundle does not load, once for all of them", async () => {
  session.set("falq:cookie-minted", "1");
  const restored: unknown[] = [];
  await sync({}, async (_extensions, restoreAccess) => {
    restored.push(...(await Promise.all([restoreAccess?.(), restoreAccess?.()])));
  });
  expect(restored).toEqual([true, true]);
  expect(asked).toEqual([GET, POST]);
});

it("hands over what the next visit preloads", async () => {
  expect((await sync()).onListing.mock.calls).toEqual([
    [
      {
        epoch: 4,
        token_pins: body.token_pins,
        keybindings: body.keybindings,
        extensions: [{ id: "board", hash: "abc", caps: ["kv"], enabled: true, has_css: true }],
      },
    ],
  ]);
});
