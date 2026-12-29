import { describe, expect, it, vi } from "vite-plus/test";

const cacheFiles = new Map<string, string>();
vi.mock("../platform/native.ts", () => ({
  t3Platform: () => ({
    readCacheFileSync: (path: string) => cacheFiles.get(path),
    writeCacheFile: async (path: string, contents: string) => {
      cacheFiles.set(path, contents);
    },
  }),
}));

import {
  classifyRoute,
  DIRECT_ROUTE_HEAD_START_MS,
  getEnvironmentRoutes,
  raceFalqRoutes,
  saveEnvironmentRoutes,
} from "./routeRacing.ts";

describe("classifyRoute", () => {
  it("classifies LAN, Tailscale, and public WAN routes accurately", () => {
    expect(classifyRoute("http://192.168.1.50:4096")).toBe("lan");
    expect(classifyRoute("http://10.0.0.12:4096")).toBe("lan");
    expect(classifyRoute("http://172.16.4.2:4096")).toBe("lan");
    expect(classifyRoute("http://172.31.255.1:4096")).toBe("lan");
    expect(classifyRoute("http://127.0.0.1:4096")).toBe("lan");
    expect(classifyRoute("http://localhost:4096")).toBe("lan");
    expect(classifyRoute("http://macbook.local:4096")).toBe("lan");
    expect(classifyRoute("http://[::1]:4096")).toBe("lan");

    expect(classifyRoute("http://100.64.0.1:4096")).toBe("tailscale");
    expect(classifyRoute("http://100.100.42.9:4096")).toBe("tailscale");
    expect(classifyRoute("http://100.127.255.254:4096")).toBe("tailscale");
    expect(classifyRoute("https://workstation.tail1234.ts.net")).toBe("tailscale");
    expect(classifyRoute("http://[fd7a:115c:a1e0::12]:4096")).toBe("tailscale");

    expect(classifyRoute("http://100.63.255.254:4096")).toBe("public");
    expect(classifyRoute("http://100.128.0.1:4096")).toBe("public");
    expect(classifyRoute("http://172.32.0.1:4096")).toBe("public");
    expect(classifyRoute("https://falq.example.com")).toBe("public");
    expect(classifyRoute("https://8.8.8.8:4096")).toBe("public");
  });
});

describe("saveEnvironmentRoutes and getEnvironmentRoutes", () => {
  it("normalizes, deduplicates, retrieves, and clears saved routes per environment", () => {
    const saved = saveEnvironmentRoutes("env-home", [
      "http://192.168.1.50:4096/",
      "https://box.tail123.ts.net///",
      "http://192.168.1.50:4096",
      "https://falq.example.com",
      "   ",
    ]);

    expect(saved).toEqual([
      "http://192.168.1.50:4096",
      "https://box.tail123.ts.net",
      "https://falq.example.com",
    ]);
    expect(getEnvironmentRoutes("env-home")).toEqual(saved);
    expect(getEnvironmentRoutes("env-unknown")).toEqual([]);

    saveEnvironmentRoutes("env-home", []);
    expect(getEnvironmentRoutes("env-home")).toEqual([]);
  });
});

describe("raceFalqRoutes", () => {
  it("gives LAN/Tailscale a 150ms head-start so fast LAN wins without touching WAN", async () => {
    expect(DIRECT_ROUTE_HEAD_START_MS).toBe(150);
    const probed: string[] = [];

    const winner = await raceFalqRoutes(
      ["http://192.168.1.50:4096", "https://falq.example.com"],
      async (url) => {
        probed.push(url);
        if (url.includes("192.168.1.50")) {
          await new Promise((r) => setTimeout(r, 15));
          return true;
        }
        return true;
      },
      { headStartMs: 150, timeoutMs: 2_000 },
    );

    expect(winner?.url).toBe("http://192.168.1.50:4096");
    expect(winner?.kind).toBe("lan");
    // WAN should never have been probed because LAN won within the 150ms head-start.
    expect(probed).toEqual(["http://192.168.1.50:4096"]);
  });

  it("launches WAN after the 150ms head-start when LAN hangs and aborts the losing LAN probe", async () => {
    const startTimes = new Map<string, number>();
    let lanAborted = false;
    const t0 = Date.now();

    const winner = await raceFalqRoutes(
      ["http://192.168.1.50:4096", "https://falq.example.com"],
      (url, signal) =>
        new Promise<boolean>((resolve) => {
          startTimes.set(url, Date.now() - t0);
          if (url.includes("192.168.1.50")) {
            signal.addEventListener(
              "abort",
              () => {
                lanAborted = true;
                resolve(false);
              },
              { once: true },
            );
            return;
          }
          setTimeout(() => resolve(true), 10);
        }),
      { headStartMs: 120, timeoutMs: 2_000 },
    );

    expect(winner?.url).toBe("https://falq.example.com");
    expect(winner?.kind).toBe("public");
    expect(lanAborted).toBe(true);
    const wanDelay = (startTimes.get("https://falq.example.com") ?? 0) - (startTimes.get("http://192.168.1.50:4096") ?? 0);
    expect(wanDelay).toBeGreaterThanOrEqual(100);
  });

  it("launches WAN immediately if all direct routes fail fast (Wi-Fi -> 5G handoff)", async () => {
    const t0 = Date.now();
    const winner = await raceFalqRoutes(
      ["http://192.168.1.50:4096", "http://100.88.1.2:4096", "https://falq.example.com"],
      async (url) => {
        if (url.includes("falq.example.com")) {
          return true;
        }
        throw new Error("EHOSTUNREACH");
      },
      { headStartMs: 300, timeoutMs: 2_000 },
    );

    const elapsed = Date.now() - t0;
    expect(winner?.url).toBe("https://falq.example.com");
    expect(winner?.kind).toBe("public");
    // Should not wait out the 300ms head-start once both direct routes fail immediately.
    expect(elapsed).toBeLessThan(150);
  });

  it("returns null when all routes fail or no routes are supplied", async () => {
    expect(await raceFalqRoutes([], async () => true)).toBeNull();
    expect(
      await raceFalqRoutes(
        ["http://192.168.1.50:4096", "https://falq.example.com"],
        async () => false,
        { headStartMs: 10, timeoutMs: 500 },
      ),
    ).toBeNull();
  });
});
