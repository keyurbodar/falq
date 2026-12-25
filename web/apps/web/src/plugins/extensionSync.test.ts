import { describe, expect, it } from "vite-plus/test";

import { readExtensionEvent } from "./extensionEvents";
import { EMPTY_LISTING, readExtensionListing } from "./extensionSync";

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
