import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resolveAppOrigin } from "./connectAuth.ts";
import { buildNewThreadLink, promptLinkAppPath } from "./promptLinks.ts";
import { providerAuthReturnUrl } from "./providerAuthReturnUrl.ts";
import { formatHostedThreadLink, hostedThreadLink } from "./threadLinks.ts";

const FALQ = "https://4243.130-210-104-105.sslip.io";
const thread = { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("t1") };
const pageAt = (origin: string) => {
  const { protocol } = new URL(origin);
  vi.stubGlobal("location", { origin, protocol });
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolveAppOrigin", () => {
  it("prefers the explicit origin, then the page's, and never makes one up", () => {
    pageAt(FALQ);
    expect(resolveAppOrigin(" https://other.example ")).toBe("https://other.example");
    expect(resolveAppOrigin()).toBe(FALQ);
    expect(resolveAppOrigin("  ")).toBe(FALQ);
    vi.stubGlobal("location", { origin: "t3code://app", protocol: "t3code:" });
    expect(resolveAppOrigin()).toBe("");
    vi.stubGlobal("location", undefined);
    expect(resolveAppOrigin()).toBe("");
  });

  it("keeps links relative outside a web page", () => {
    vi.stubGlobal("location", undefined);
    expect(hostedThreadLink(thread)).toBe("/threads/env-1/t1");
    expect(buildNewThreadLink({ prompt: "a & b" })).toBe("/new?prompt=a+%26+b");
  });
});

describe("links on a self-hosted page", () => {
  beforeEach(() => pageAt(FALQ));

  it("copies thread and prompt links that name the page's own origin", () => {
    expect(hostedThreadLink(thread)).toBe(`${FALQ}/threads/env-1/t1`);
    expect(formatHostedThreadLink(thread, "Fix")).toBe(`[Fix](${FALQ}/threads/env-1/t1)`);
    const link = buildNewThreadLink({ prompt: "go", model: "opus", provider: "claude" });
    expect(link).toBe(`${FALQ}/new?prompt=go&provider=claude&model=opus`);
    expect(promptLinkAppPath(link)).toBe("/new?prompt=go&provider=claude&model=opus");
  });

  it("still opens links someone copied from T3's hosted app", () => {
    expect(promptLinkAppPath("https://app.t3.codes/new?prompt=go")).toBe("/new?prompt=go");
    expect(promptLinkAppPath("https://attacker.example/new?prompt=go")).toBeNull();
    expect(promptLinkAppPath("https://app.t3.codes/new?prompt=go", FALQ)).toBeNull();
  });

  it("returns a sign-in to the page's own origin and to no other site", () => {
    expect(providerAuthReturnUrl(`${FALQ}/settings/providers?instanceId=work&code=secret`)).toBe(
      `${FALQ}/settings/providers?instanceId=work`,
    );
    expect(providerAuthReturnUrl("https://attacker.example/welcome")).toBeUndefined();
    expect(providerAuthReturnUrl(`${FALQ}/welcome`, "https://other.example")).toBeUndefined();
  });

  it("reads its own thread links inside messages", async () => {
    vi.resetModules();
    const links = await import("./threadLinks.ts");
    const markdown = `See ${FALQ}/threads/env-1/t1. Or https://app.t3.codes/threads/env-1/t2`;
    expect(links.hasThreadLinks(`${FALQ}/threads/env-1/t1`)).toBe(true);
    expect(links.threadLinkRefs(markdown, EnvironmentId.make("env-1"))).toEqual([
      thread,
      { environmentId: "env-1", threadId: "t2" },
    ]);
    expect(links.parseThreadLinkHref(`${FALQ}/threads/env-1/t1`)).toEqual({
      ...thread,
      hosted: true,
    });
    expect(links.parseThreadLinkHref("https://attacker.example/threads/env-1/t1")).toBeNull();
  });
});
