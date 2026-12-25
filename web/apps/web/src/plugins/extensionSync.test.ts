import { describe, expect, it, vi } from "vite-plus/test";

import { readAppPath, runCoreCommand, setCoreRouter } from "./coreCommands";
import { readExtensionEvent } from "./extensionEvents";
import { EMPTY_LISTING, readExtensionListing, toHotSnapshotExtensions } from "./extensionSync";

const entry = {
  id: "board",
  enabled: true,
  bundle_hash: "abc",
  lifecycle_state: "active",
  caps: { kv: true, ui_slots: true, http: false },
};

describe("readExtensionListing", () => {
  it("reads enabled extensions with the capabilities they were granted", () => {
    expect(
      readExtensionListing({
        extensions: [{ ...entry, has_css: true, requires: ["base"], priority: 3 }],
      }).extensions,
    ).toEqual([
      {
        id: "board",
        hash: "abc",
        caps: ["kv", "ui_slots"],
        hasStyle: true,
        requires: ["base"],
        provides: [],
        priority: 3,
      },
    ]);
  });

  it("takes a bare list, and capabilities by name", () => {
    expect(readExtensionListing([{ ...entry, caps: ["kv", "root"] }]).extensions[0]?.caps).toEqual([
      "kv",
    ]);
  });

  it("falls back to the last bundle that worked", () => {
    expect(
      readExtensionListing([{ ...entry, bundle_hash: null, last_good_hash: "old" }]).extensions[0]
        ?.hash,
    ).toBe("old");
  });

  it("reads hot-snapshot extensions via hash fallback and emits bundle_hash alongside hash", () => {
    const listing = readExtensionListing({
      epoch: 7,
      extensions: [entry],
    });
    const hot = toHotSnapshotExtensions({ epoch: 7 }, listing);
    expect(hot.extensions).toEqual([
      {
        id: "board",
        hash: "abc",
        bundle_hash: "abc",
        caps: ["kv", "ui_slots"],
        enabled: true,
        has_css: false,
      },
    ]);
    // Round-trip through readExtensionListing (including legacy hot snapshots that only had `hash`).
    expect(readExtensionListing(hot).extensions.map(({ id, hash }) => ({ id, hash }))).toEqual([
      { id: "board", hash: "abc" },
    ]);
    const legacyHot = {
      ...hot,
      extensions: hot.extensions.map((item) => {
        const { bundle_hash: _drop, ...rest } = item as Record<string, unknown>;
        return rest;
      }),
    };
    expect(readExtensionListing(legacyHot).extensions.map(({ id, hash }) => ({ id, hash }))).toEqual([
      { id: "board", hash: "abc" },
    ]);
  });

  it.each([
    ["off", { ...entry, enabled: false }],
    ["quarantined", { ...entry, lifecycle_state: "quarantined" }],
    ["not built", { ...entry, bundle_hash: null }],
    ["nameless", { ...entry, id: 7 }],
    ["not an object", "board"],
  ])("leaves out one that is %s, and keeps the others", (_why, bad) => {
    const { extensions } = readExtensionListing([bad, { ...entry, id: "good" }]);
    expect(extensions.map(({ id }) => id)).toEqual(["good"]);
  });

  it.each([null, 3, "x", {}, { extensions: "no" }])("reads %j as no extensions", (body) => {
    expect(readExtensionListing(body)).toEqual(EMPTY_LISTING);
  });
});

describe("the user's own settings in the listing", () => {
  it("reads pins and keys, and leaves out what it cannot use", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { tokenPins, keybindings } = readExtensionListing({
      extensions: [],
      token_pins: { "chat.composer": "board", "shell.header": 3 },
      keybindings: { "g n": "core:thread.next", "g x": false, "g y": 7 },
    });
    expect(tokenPins).toEqual({ "chat.composer": "board" });
    expect(keybindings).toEqual([
      { keys: "g n", command: "core:thread.next" },
      { keys: "g x", command: null },
    ]);
    vi.restoreAllMocks();
  });
});

describe("core commands", () => {
  it.each(["/settings", "/p/board?tab=1#top"])("navigates to %s", (target) => {
    const push = vi.fn();
    const release = setCoreRouter({ history: { push } } as never);
    runCoreCommand("core:navigate", { to: target });
    runCoreCommand("core:navigate", target);
    release();
    expect(push.mock.calls).toEqual([[target], [target]]);
  });

  it.each([
    "https://evil.example",
    "//evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "/.//evil.example",
    "javascript:alert(1)",
    "settings",
    "",
    7,
    null,
  ])("does not navigate to %j", (target) => {
    expect(readAppPath(target)).toBeNull();
    expect(() => runCoreCommand("core:navigate", { to: target })).toThrow(/path of this app/);
  });

  it.each(["core:thread.delete", "core:constructor", "constructor"])("has no %s", (id) => {
    expect(() => runCoreCommand(id, null)).toThrow(/There is no command/);
  });
});

describe("readExtensionEvent", () => {
  it.each([
    { event: "marks_updated", data: { id: "t1" } },
    { type: "event", payload: { type: "marks_updated", data: { id: "t1" } } },
  ])("finds the event in %j", (frame) => {
    expect(readExtensionEvent(JSON.stringify(frame))).toEqual({
      name: "marks_updated",
      data: { id: "t1" },
    });
  });

  it.each([
    "",
    'not json but "marks_updated"',
    JSON.stringify({ type: "delta", text: 'say "marks_updated"' }),
    new ArrayBuffer(4),
  ])("ignores other frames", (frame) => {
    expect(readExtensionEvent(frame)).toBeNull();
  });
});
