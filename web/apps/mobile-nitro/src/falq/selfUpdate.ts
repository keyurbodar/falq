import { platformFetch } from "../platform/globals.ts";
import { t3Platform, toArrayBuffer } from "../platform/native.ts";
import type { FalqOsBridge } from "./phoneRpcBridge.ts";

function resolveFalqOsBridge(): FalqOsBridge | null {
  const fromBridge = (globalThis as { readonly __FALQ_OS_BRIDGE__?: unknown }).__FALQ_OS_BRIDGE__;
  if (fromBridge && typeof fromBridge === "object") {
    return fromBridge as FalqOsBridge;
  }
  const fromNative = (globalThis as { readonly __FALQ_OS_NATIVE__?: unknown }).__FALQ_OS_NATIVE__;
  if (fromNative && typeof fromNative === "object") {
    return fromNative as FalqOsBridge;
  }
  return null;
}

export const DEFAULT_GITHUB_RELEASES_URL =
  "https://api.github.com/repos/keyurbodar/falq/releases/latest";

export type FalqApkFlavor = "standard" | "full";

export interface FalqApkArtifact {
  readonly flavor: FalqApkFlavor;
  readonly url: string;
  readonly sha256: string | null;
  readonly sizeBytes?: number;
  readonly filename?: string;
}

export interface FalqMobileUpdateInfo {
  readonly currentVersion: string;
  readonly latestVersion: string;
  readonly updateAvailable: boolean;
  readonly source: "server" | "github";
  readonly releaseNotes: string;
  readonly publishedAt: string | null;
  readonly artifacts: Readonly<Partial<Record<FalqApkFlavor, FalqApkArtifact>>>;
}

export interface CheckForFalqMobileUpdateParams {
  readonly currentVersion?: string;
  readonly httpBaseUrl?: string | null;
  readonly bearerToken?: string | null;
  readonly githubReleasesUrl?: string;
  readonly fetchFn?: typeof globalThis.fetch;
}

export interface DownloadAndInstallUpdateOptions {
  readonly bearerToken?: string | null;
  readonly fetchFn?: typeof globalThis.fetch;
  readonly writeCacheFileBytes?: (relativePath: string, bytes: Uint8Array) => Promise<string>;
  readonly falqOs?: FalqOsBridge | null;
}

export type DownloadAndInstallUpdateResult =
  | {
      readonly ok: true;
      readonly stage: "installed";
      readonly flavor: FalqApkFlavor;
      readonly localPath: string;
      readonly sha256Verified: boolean;
    }
  | {
      readonly ok: false;
      readonly stage:
        | "no_artifact"
        | "download_failed"
        | "checksum_mismatch"
        | "write_failed"
        | "native_unavailable"
        | "install_failed";
      readonly flavor: FalqApkFlavor;
      readonly localPath?: string;
      readonly sha256Verified: boolean;
      readonly error: string;
    };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

function parseSemver(input: string): ParsedSemver {
  const trimmed = input.trim().replace(/^[vV]/, "");
  const withoutBuild = trimmed.split("+", 1)[0] ?? "";
  const hyphenIndex = withoutBuild.indexOf("-");
  const corePart = hyphenIndex === -1 ? withoutBuild : withoutBuild.slice(0, hyphenIndex);
  const prePart = hyphenIndex === -1 ? "" : withoutBuild.slice(hyphenIndex + 1);
  const coreSegments = corePart.split(".");
  const toNonNegInt = (segment: string | undefined): number => {
    if (!segment) return 0;
    const match = /^\d+/.exec(segment);
    return match ? Number.parseInt(match[0], 10) : 0;
  };
  return {
    major: toNonNegInt(coreSegments[0]),
    minor: toNonNegInt(coreSegments[1]),
    patch: toNonNegInt(coreSegments[2]),
    prerelease: prePart.length > 0 ? prePart.split(".").filter((s) => s.length > 0) : [],
  };
}

/**
 * Compares two SemVer strings (`a` and `b`), tolerating optional leading `v` and build metadata.
 * Returns `-1` if `a < b`, `0` if `a === b`, or `1` if `a > b`.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const maxLen = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < maxLen; i++) {
    const segA = aPre[i];
    const segB = bPre[i];
    if (segA === undefined) return -1;
    if (segB === undefined) return 1;
    if (segA === segB) continue;

    const aNum = /^\d+$/.test(segA);
    const bNum = /^\d+$/.test(segB);
    if (aNum && bNum) {
      const na = Number.parseInt(segA, 10);
      const nb = Number.parseInt(segB, 10);
      if (na !== nb) return na < nb ? -1 : 1;
      continue;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return segA < segB ? -1 : 1;
  }

  return 0;
}

function normalizeSha256Hex(raw: string): string | null {
  const cleaned = raw.trim().replace(/^sha256:/i, "").trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(cleaned) ? cleaned : null;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function constantTimeHexEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

// Pure-TS SHA-256 fallback (FIPS 180-4) used only when neither SubtleCrypto nor native T3Platform is available.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Pure(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const paddedLen = (((data.length + 9 + 63) >> 6) << 6);
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === "function") {
    try {
      const digest = await subtle.digest("SHA-256", toArrayBuffer(bytes));
      return bytesToHex(new Uint8Array(digest));
    } catch {
      // Fall through to native / pure-TS fallback.
    }
  }
  try {
    const native = t3Platform();
    if (typeof native.digest === "function") {
      return bytesToHex(new Uint8Array(native.digest("SHA-256", toArrayBuffer(bytes))));
    }
  } catch {
    // Fall through to pure-TS implementation.
  }
  return bytesToHex(sha256Pure(bytes));
}

/**
 * Verifies that `bytes` matches `expectedHex` (64-char SHA-256 hex, optional `sha256:` prefix).
 */
export async function verifySha256Hex(
  bytes: Uint8Array | ArrayBuffer,
  expectedHex: string,
): Promise<boolean> {
  const normalizedExpected = normalizeSha256Hex(expectedHex);
  if (!normalizedExpected) return false;
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const actualHex = await computeSha256Hex(view);
  return constantTimeHexEquals(actualHex, normalizedExpected);
}

function resolveInstalledVersion(explicit?: string): string {
  const trimmed = explicit?.trim();
  if (trimmed) return trimmed;
  try {
    const raw = t3Platform().appVersion();
    const firstToken = raw.trim().split(/\s+/, 1)[0];
    return firstToken || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function extractDigestFromNotes(notes: string, filename: string): string | null {
  if (!notes || !filename) return null;
  const escaped = filename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const forward = new RegExp(`([0-9a-fA-F]{64})\\s+\\*?${escaped}`);
  const forwardMatch = forward.exec(notes);
  if (forwardMatch?.[1]) return normalizeSha256Hex(forwardMatch[1]);
  const reverse = new RegExp(`${escaped}[^0-9a-fA-F]*([0-9a-fA-F]{64})`);
  const reverseMatch = reverse.exec(notes);
  return reverseMatch?.[1] ? normalizeSha256Hex(reverseMatch[1]) : null;
}

function parseArtifactRecord(
  flavor: FalqApkFlavor,
  value: unknown,
  baseUrl?: string,
): FalqApkArtifact | null {
  if (!isRecord(value)) return null;
  const rawUrl =
    typeof value.url === "string"
      ? value.url.trim()
      : typeof value.download_url === "string"
        ? value.download_url.trim()
        : typeof value.browser_download_url === "string"
          ? value.browser_download_url.trim()
          : "";
  if (!rawUrl) return null;
  const url =
    /^https?:\/\//i.test(rawUrl) || !baseUrl
      ? rawUrl
      : `${baseUrl.replace(/\/+$/, "")}${rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`}`;
  const rawSha =
    typeof value.sha256 === "string"
      ? value.sha256
      : typeof value.digest === "string"
        ? value.digest
        : "";
  const sha256 = rawSha ? normalizeSha256Hex(rawSha) : null;
  const sizeBytes =
    typeof value.size_bytes === "number"
      ? value.size_bytes
      : typeof value.size === "number"
        ? value.size
        : undefined;
  const filename = typeof value.filename === "string" ? value.filename : typeof value.name === "string" ? value.name : undefined;
  return {
    flavor,
    url,
    sha256,
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
    ...(filename === undefined ? {} : { filename }),
  };
}

function parseUpdatePayload(
  payload: unknown,
  source: "server" | "github",
  currentVersion: string,
  baseUrl?: string,
): FalqMobileUpdateInfo | null {
  if (!isRecord(payload)) return null;
  const rawVersion =
    (typeof payload.version === "string" && payload.version.trim()) ||
    (typeof payload.latest_version === "string" && payload.latest_version.trim()) ||
    (typeof payload.tag_name === "string" && payload.tag_name.trim()) ||
    "";
  if (!rawVersion) return null;

  const latestVersion = rawVersion.replace(/^[vV]/, "");
  const releaseNotes =
    typeof payload.release_notes === "string"
      ? payload.release_notes
      : typeof payload.body === "string"
        ? payload.body
        : "";
  const publishedAt =
    typeof payload.published_at === "string" && payload.published_at.trim().length > 0
      ? payload.published_at.trim()
      : null;

  const artifacts: Partial<Record<FalqApkFlavor, FalqApkArtifact>> = {};

  if (isRecord(payload.artifacts)) {
    const standard = parseArtifactRecord("standard", payload.artifacts.standard, baseUrl);
    if (standard) artifacts.standard = standard;
    const full = parseArtifactRecord("full", payload.artifacts.full, baseUrl);
    if (full) artifacts.full = full;
  }

  if (!artifacts.standard && typeof payload.standard_apk_url === "string" && payload.standard_apk_url.trim()) {
    artifacts.standard = {
      flavor: "standard",
      url: payload.standard_apk_url.trim(),
      sha256:
        typeof payload.standard_sha256 === "string"
          ? normalizeSha256Hex(payload.standard_sha256)
          : null,
    };
  }
  if (!artifacts.full && typeof payload.full_apk_url === "string" && payload.full_apk_url.trim()) {
    artifacts.full = {
      flavor: "full",
      url: payload.full_apk_url.trim(),
      sha256:
        typeof payload.full_sha256 === "string" ? normalizeSha256Hex(payload.full_sha256) : null,
    };
  }

  if (Array.isArray(payload.assets)) {
    for (const rawAsset of payload.assets as readonly unknown[]) {
      if (!isRecord(rawAsset)) continue;
      const name = typeof rawAsset.name === "string" ? rawAsset.name.trim() : "";
      if (!name.toLowerCase().endsWith(".apk")) continue;
      const lower = name.toLowerCase();
      const flavor: FalqApkFlavor = lower.includes("full") ? "full" : "standard";
      if (artifacts[flavor]) continue;
      const parsed = parseArtifactRecord(flavor, rawAsset, baseUrl);
      if (!parsed) continue;
      const sha256 = parsed.sha256 ?? extractDigestFromNotes(releaseNotes, name);
      artifacts[flavor] = { ...parsed, sha256 };
    }
  }

  return {
    currentVersion,
    latestVersion,
    updateAvailable: compareSemver(latestVersion, currentVersion) > 0,
    source,
    releaseNotes,
    publishedAt,
    artifacts,
  };
}

/**
 * Checks for a newer Falq Mobile release, preferring the connected server's
 * `GET /api/v1/mobile/latest` endpoint and falling back to GitHub Releases.
 */
export async function checkForFalqMobileUpdate(
  params: CheckForFalqMobileUpdateParams = {},
): Promise<FalqMobileUpdateInfo | null> {
  const currentVersion = resolveInstalledVersion(params.currentVersion);
  const fetcher = params.fetchFn ?? platformFetch;
  const base = params.httpBaseUrl?.trim().replace(/\/+$/, "") ?? "";

  if (base.length > 0) {
    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      const token = params.bearerToken?.trim();
      if (token) headers["Authorization"] = `Bearer ${token}`;
      const res = await fetcher(`${base}/api/v1/mobile/latest`, {
        method: "GET",
        headers,
      });
      if (res.ok) {
        const json: unknown = await res.json();
        const parsed = parseUpdatePayload(json, "server", currentVersion, base);
        if (parsed) return parsed;
      }
    } catch {
      // Fall back to GitHub Releases if connected server check fails.
    }
  }

  const githubUrl = params.githubReleasesUrl ?? DEFAULT_GITHUB_RELEASES_URL;
  try {
    const res = await fetcher(githubUrl, {
      method: "GET",
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) return null;
    const json: unknown = await res.json();
    return parseUpdatePayload(json, "github", currentVersion);
  } catch {
    return null;
  }
}

function sanitizeVersionForFilename(version: string): string {
  return version.replace(/[^a-zA-Z0-9._-]/g, "_") || "latest";
}

/**
 * Downloads the chosen APK flavor (`"standard"` or `"full"`), verifies its SHA-256 digest when
 * provided, caches it locally, and triggers `FalqOS.installApk(localPath)` when the native bridge
 * is present.
 */
export async function downloadAndInstallUpdate(
  update: FalqMobileUpdateInfo,
  flavor: FalqApkFlavor,
  options: DownloadAndInstallUpdateOptions = {},
): Promise<DownloadAndInstallUpdateResult> {
  const artifact = update.artifacts[flavor];
  if (!artifact || !artifact.url.trim()) {
    return {
      ok: false,
      stage: "no_artifact",
      flavor,
      sha256Verified: false,
      error: `No '${flavor}' APK artifact is available for version ${update.latestVersion}.`,
    };
  }

  const fetcher = options.fetchFn ?? platformFetch;
  const headers: Record<string, string> = {};
  if (update.source === "server" && options.bearerToken?.trim()) {
    headers["Authorization"] = `Bearer ${options.bearerToken.trim()}`;
  }

  let bytes: Uint8Array;
  try {
    const res = await fetcher(artifact.url, { method: "GET", headers });
    if (!res.ok) {
      return {
        ok: false,
        stage: "download_failed",
        flavor,
        sha256Verified: false,
        error: `APK download failed with HTTP ${res.status}.`,
      };
    }
    const buf = await res.arrayBuffer();
    bytes = new Uint8Array(buf);
  } catch (error) {
    return {
      ok: false,
      stage: "download_failed",
      flavor,
      sha256Verified: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let sha256Verified = false;
  if (artifact.sha256) {
    const matches = await verifySha256Hex(bytes, artifact.sha256);
    if (!matches) {
      return {
        ok: false,
        stage: "checksum_mismatch",
        flavor,
        sha256Verified: false,
        error: `SHA-256 checksum mismatch for ${flavor} APK.`,
      };
    }
    sha256Verified = true;
  }

  const relativePath = `updates/falq-${sanitizeVersionForFilename(update.latestVersion)}-${flavor}.apk`;
  let localPath: string;
  try {
    if (options.writeCacheFileBytes) {
      localPath = await options.writeCacheFileBytes(relativePath, bytes);
    } else {
      await t3Platform().writeCacheFileBytes(relativePath, toArrayBuffer(bytes));
      localPath = relativePath;
    }
  } catch (error) {
    return {
      ok: false,
      stage: "write_failed",
      flavor,
      sha256Verified,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const falqOs = options.falqOs === undefined ? resolveFalqOsBridge() : options.falqOs;
  if (!falqOs || typeof falqOs.installApk !== "function") {
    return {
      ok: false,
      stage: "native_unavailable",
      flavor,
      localPath,
      sha256Verified,
      error: "FalqOS.installApk native bridge is not available in this build.",
    };
  }

  try {
    const installed = await falqOs.installApk(localPath);
    if (!installed) {
      return {
        ok: false,
        stage: "install_failed",
        flavor,
        localPath,
        sha256Verified,
        error: "Android package installer could not be launched for the downloaded APK.",
      };
    }
    return {
      ok: true,
      stage: "installed",
      flavor,
      localPath,
      sha256Verified,
    };
  } catch (error) {
    return {
      ok: false,
      stage: "install_failed",
      flavor,
      localPath,
      sha256Verified,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
