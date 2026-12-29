import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../platform/globals.ts", () => ({
  platformFetch: globalThis.fetch,
}));
vi.mock("../platform/native.ts", () => ({
  t3Platform: () => {
    throw new Error("T3Platform unavailable in unit test");
  },
  toArrayBuffer: (bytes: Uint8Array) =>
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
}));

import {
  checkForFalqMobileUpdate,
  compareSemver,
  DEFAULT_GITHUB_RELEASES_URL,
  downloadAndInstallUpdate,
  verifySha256Hex,
} from "./selfUpdate.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Known SHA-256 of UTF-8 "hello world"
const HELLO_WORLD_SHA256 = "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9";
// Known SHA-256 of empty bytes ""
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

describe("compareSemver", () => {
  it("orders major, minor, patch, v-prefixes, and prereleases according to SemVer 2.0", () => {
    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
    expect(compareSemver("v1.2.3", "1.2.3+build.42")).toBe(0);
    expect(compareSemver("1.2.0", "1.10.0")).toBe(-1);
    expect(compareSemver("2.0.0", "1.9.9")).toBe(1);
    expect(compareSemver("1.2.3-alpha.1", "1.2.3-alpha.2")).toBe(-1);
    expect(compareSemver("1.2.3-alpha.10", "1.2.3-alpha.2")).toBe(1);
    expect(compareSemver("1.2.3-rc.1", "1.2.3")).toBe(-1);
    expect(compareSemver("1.2.3", "1.2.3-rc.1")).toBe(1);
    expect(compareSemver("1.2", "1.2.0")).toBe(0);
  });
});

describe("verifySha256Hex", () => {
  it("verifies valid digests (including uppercase and sha256: prefix) and rejects mismatches", async () => {
    const encoder = new TextEncoder();
    expect(await verifySha256Hex(encoder.encode("hello world"), HELLO_WORLD_SHA256)).toBe(true);
    expect(
      await verifySha256Hex(
        encoder.encode("hello world"),
        `sha256:${HELLO_WORLD_SHA256.toUpperCase()}`,
      ),
    ).toBe(true);
    expect(await verifySha256Hex(new Uint8Array(0), EMPTY_SHA256)).toBe(true);
    expect(await verifySha256Hex(encoder.encode("tampered"), HELLO_WORLD_SHA256)).toBe(false);
    expect(await verifySha256Hex(encoder.encode("hello world"), "not-a-sha")).toBe(false);
  });
});

describe("checkForFalqMobileUpdate", () => {
  it("checks connected server GET /api/v1/mobile/latest with Bearer token first", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, auth: new Headers(init?.headers).get("Authorization") });
      return jsonResponse({
        version: "2.1.0",
        release_notes: "Faster route racing",
        published_at: "2026-12-20T00:00:00Z",
        artifacts: {
          standard: {
            url: "/downloads/falq-2.1.0-standard.apk",
            sha256: HELLO_WORLD_SHA256,
            size_bytes: 12_000_000,
          },
          full: {
            url: "/downloads/falq-2.1.0-full.apk",
            sha256: EMPTY_SHA256,
            size_bytes: 28_000_000,
          },
        },
      });
    }) as typeof globalThis.fetch;

    const info = await checkForFalqMobileUpdate({
      currentVersion: "2.0.0",
      httpBaseUrl: "https://falq.home.lan/",
      bearerToken: "fk_live",
      fetchFn,
    });

    expect(seen).toEqual([
      { url: "https://falq.home.lan/api/v1/mobile/latest", auth: "Bearer fk_live" },
    ]);
    expect(info).toEqual({
      currentVersion: "2.0.0",
      latestVersion: "2.1.0",
      updateAvailable: true,
      source: "server",
      releaseNotes: "Faster route racing",
      publishedAt: "2026-12-20T00:00:00Z",
      artifacts: {
        standard: {
          flavor: "standard",
          url: "https://falq.home.lan/downloads/falq-2.1.0-standard.apk",
          sha256: HELLO_WORLD_SHA256,
          sizeBytes: 12_000_000,
        },
        full: {
          flavor: "full",
          url: "https://falq.home.lan/downloads/falq-2.1.0-full.apk",
          sha256: EMPTY_SHA256,
          sizeBytes: 28_000_000,
        },
      },
    });
  });

  it("falls back to GitHub Releases API when server returns 404 and parses standard/full APKs", async () => {
    const requested: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requested.push(url);
      if (url.endsWith("/api/v1/mobile/latest")) {
        return new Response("Not Found", { status: 404 });
      }
      if (url === DEFAULT_GITHUB_RELEASES_URL) {
        return jsonResponse({
          tag_name: "v1.5.0",
          body: `${HELLO_WORLD_SHA256}  falq-mobile-1.5.0-standard.apk`,
          published_at: "2026-12-28T12:00:00Z",
          assets: [
            {
              name: "falq-mobile-1.5.0-standard.apk",
              browser_download_url: "https://github.com/keyurbodar/falq/releases/download/v1.5.0/falq-mobile-1.5.0-standard.apk",
              size: 14_000_000,
            },
            {
              name: "falq-mobile-1.5.0-full.apk",
              browser_download_url: "https://github.com/keyurbodar/falq/releases/download/v1.5.0/falq-mobile-1.5.0-full.apk",
              digest: `sha256:${EMPTY_SHA256}`,
              size: 32_000_000,
            },
          ],
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof globalThis.fetch;

    const info = await checkForFalqMobileUpdate({
      currentVersion: "1.5.0",
      httpBaseUrl: "http://127.0.0.1:4096",
      fetchFn,
    });

    expect(requested).toEqual([
      "http://127.0.0.1:4096/api/v1/mobile/latest",
      DEFAULT_GITHUB_RELEASES_URL,
    ]);
    expect(info?.source).toBe("github");
    expect(info?.latestVersion).toBe("1.5.0");
    expect(info?.updateAvailable).toBe(false);
    expect(info?.artifacts.standard?.sha256).toBe(HELLO_WORLD_SHA256);
    expect(info?.artifacts.full?.sha256).toBe(EMPTY_SHA256);
  });
});

describe("downloadAndInstallUpdate", () => {
  it("downloads APK, verifies SHA-256, writes local file, and invokes FalqOS.installApk", async () => {
    const apkBytes = new TextEncoder().encode("hello world");
    const installedPaths: string[] = [];
    const written: Array<{ path: string; size: number }> = [];

    const update = {
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      updateAvailable: true,
      source: "github" as const,
      releaseNotes: "",
      publishedAt: null,
      artifacts: {
        standard: {
          flavor: "standard" as const,
          url: "https://example.com/falq-standard.apk",
          sha256: HELLO_WORLD_SHA256,
        },
        full: {
          flavor: "full" as const,
          url: "https://example.com/falq-full.apk",
          sha256: HELLO_WORLD_SHA256,
        },
      },
    };

    const fetchFn = (async () => new Response(apkBytes, { status: 200 })) as typeof globalThis.fetch;

    const res = await downloadAndInstallUpdate(update, "full", {
      fetchFn,
      writeCacheFileBytes: async (relativePath, bytes) => {
        written.push({ path: relativePath, size: bytes.length });
        return `/data/cache/${relativePath}`;
      },
      falqOs: {
        installApk: (localPath) => {
          installedPaths.push(localPath);
          return true;
        },
      },
    });

    expect(res).toEqual({
      ok: true,
      stage: "installed",
      flavor: "full",
      localPath: "/data/cache/updates/falq-1.1.0-full.apk",
      sha256Verified: true,
    });
    expect(written).toEqual([{ path: "updates/falq-1.1.0-full.apk", size: apkBytes.length }]);
    expect(installedPaths).toEqual(["/data/cache/updates/falq-1.1.0-full.apk"]);
  });

  it("refuses to write or install when SHA-256 checksum mismatches", async () => {
    let wrote = false;
    let installed = false;
    const update = {
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      updateAvailable: true,
      source: "server" as const,
      releaseNotes: "",
      publishedAt: null,
      artifacts: {
        standard: {
          flavor: "standard" as const,
          url: "https://falq.local/falq-standard.apk",
          sha256: HELLO_WORLD_SHA256,
        },
      },
    };

    const fetchFn = (async () =>
      new Response(new TextEncoder().encode("corrupted bytes"), { status: 200 })) as typeof globalThis.fetch;

    const res = await downloadAndInstallUpdate(update, "standard", {
      fetchFn,
      writeCacheFileBytes: async (p) => {
        wrote = true;
        return p;
      },
      falqOs: {
        installApk: () => {
          installed = true;
          return true;
        },
      },
    });

    expect(res.ok).toBe(false);
    expect(res.stage).toBe("checksum_mismatch");
    expect(wrote).toBe(false);
    expect(installed).toBe(false);
  });

  it("returns native_unavailable cleanly when FalqOS.installApk is absent", async () => {
    const update = {
      currentVersion: "1.0.0",
      latestVersion: "1.2.0",
      updateAvailable: true,
      source: "github" as const,
      releaseNotes: "",
      publishedAt: null,
      artifacts: {
        standard: {
          flavor: "standard" as const,
          url: "https://example.com/falq-standard.apk",
          sha256: null,
        },
      },
    };

    const fetchFn = (async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 })) as typeof globalThis.fetch;

    const res = await downloadAndInstallUpdate(update, "standard", {
      fetchFn,
      writeCacheFileBytes: async (p) => `/tmp/${p}`,
      falqOs: null,
    });

    expect(res.ok).toBe(false);
    expect(res.stage).toBe("native_unavailable");
    expect(res.localPath).toBe("/tmp/updates/falq-1.2.0-standard.apk");
  });
});
