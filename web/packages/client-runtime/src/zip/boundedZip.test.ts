/// <reference types="node" />
import * as NodeZlib from "node:zlib";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { boundedZip } from "./boundedZip.ts";

interface SyntheticZipEntry {
  name: string;
  data: Uint8Array;
  method?: 0 | 8;
  dosTime?: number;
  dataDescriptor?: boolean;
  trailingJunk?: Uint8Array;
  overrideUncompSize?: number;
  externalAttrs?: number;
}

function buildZip(entries: readonly SyntheticZipEntry[]): ArrayBuffer {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const method = entry.method ?? 8;
    const flags = entry.dataDescriptor ? 0x0008 : 0;
    const dosTime = entry.dosTime ?? 0;
    const compressedBase =
      method === 0 ? entry.data : new Uint8Array(NodeZlib.deflateRawSync(entry.data));
    const compressed = entry.trailingJunk
      ? new Uint8Array([...compressedBase, ...entry.trailingJunk])
      : compressedBase;
    const uncompSize = entry.overrideUncompSize ?? entry.data.byteLength;
    const compSize = compressed.byteLength;
    const localHeaderOffset = offset;

    const local = new Uint8Array(30 + nameBytes.byteLength);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, flags, true);
    localView.setUint16(8, method, true);
    localView.setUint32(10, dosTime, true);
    localView.setUint32(14, 0, true);
    localView.setUint32(18, entry.dataDescriptor ? 0 : compSize, true);
    localView.setUint32(22, entry.dataDescriptor ? 0 : uncompSize, true);
    localView.setUint16(26, nameBytes.byteLength, true);
    localView.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    parts.push(local, compressed);
    offset += local.byteLength + compressed.byteLength;

    if (entry.dataDescriptor) {
      const desc = new Uint8Array(16);
      const descView = new DataView(desc.buffer);
      descView.setUint32(0, 0x08074b50, true);
      descView.setUint32(4, 0, true);
      descView.setUint32(8, compSize, true);
      descView.setUint32(12, uncompSize, true);
      parts.push(desc);
      offset += desc.byteLength;
    }

    const central = new Uint8Array(46 + nameBytes.byteLength);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 0x0314, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, flags, true);
    centralView.setUint16(10, method, true);
    centralView.setUint32(12, dosTime, true);
    centralView.setUint32(16, 0, true);
    centralView.setUint32(20, compSize, true);
    centralView.setUint32(24, uncompSize, true);
    centralView.setUint16(28, nameBytes.byteLength, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, entry.externalAttrs ?? 0, true);
    centralView.setUint32(42, localHeaderOffset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const part of centralParts) {
    parts.push(part);
    cdSize += part.byteLength;
  }

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, cdSize, true);
  eocdView.setUint32(16, cdOffset, true);
  eocdView.setUint16(20, 0, true);
  parts.push(eocd);

  const out = new Uint8Array(cdOffset + cdSize + eocd.byteLength);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out.buffer;
}

describe("boundedZip", () => {
  it("enforces xmlLimit case-insensitively on unencrypted and encrypted ZIP entries", async () => {
    const payload = "x".repeat(200);
    const bytes = buildZip([
      { name: "word/document.XML", data: new TextEncoder().encode(payload), method: 0 },
    ]);
    await expect(boundedZip(bytes, 1000, { xmlLimit: 100 })).rejects.toMatchObject({
      code: "archive-expanded-too-large",
    });

    const { Uint8ArrayWriter, TextReader, ZipWriter } =
      await import("@zip.js/zip.js/index-native.js");
    const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
    await writer.add("word/document.XML", new TextReader(payload), { password: "open me" });
    const encryptedBytes = (await writer.close()).buffer;
    await expect(
      boundedZip(encryptedBytes, 1000, { password: "open me", xmlLimit: 100 }),
    ).rejects.toMatchObject({
      code: "archive-expanded-too-large",
    });
  });

  it("matches JSZip bytes, directory flags, and UTC DOS timestamps across STORE, DEFLATE, and data descriptors", async () => {
    const encoder = new TextEncoder();
    const dosTime = (44 << 25) | (12 << 21) | (3 << 16) | (14 << 11) | (15 << 5) | 8;
    const bytes = buildZip([
      {
        name: "dir/",
        data: new Uint8Array(0),
        method: 0,
        dosTime: 0,
        externalAttrs: (0o040755 << 16) | 0x10,
      },
      {
        name: "stored.txt",
        data: encoder.encode("plain stored content"),
        method: 0,
        dosTime,
      },
      {
        name: "deflated.txt",
        data: encoder.encode("compressed payload ".repeat(500)),
        method: 8,
        dosTime,
        dataDescriptor: true,
      },
      {
        name: "empty.txt",
        data: new Uint8Array(0),
        method: 8,
        dosTime: 0,
      },
    ]);

    const actual = await boundedZip(bytes);
    expect([...actual.keys()]).toEqual(["dir/", "stored.txt", "deflated.txt", "empty.txt"]);
    expect(actual.get("dir/")).toEqual({
      bytes: new Uint8Array(0),
      date: new Date("1979-11-30T00:00:00.000Z"),
      directory: true,
    });
    expect(new TextDecoder().decode(actual.get("stored.txt")?.bytes)).toBe("plain stored content");
    expect(actual.get("stored.txt")?.date.toISOString()).toBe("2024-12-03T14:15:16.000Z");
    expect(actual.get("stored.txt")?.directory).toBe(false);
    expect(new TextDecoder().decode(actual.get("deflated.txt")?.bytes)).toBe(
      "compressed payload ".repeat(500),
    );
    expect(actual.get("deflated.txt")?.date.toISOString()).toBe("2024-12-03T14:15:16.000Z");
    expect(actual.get("empty.txt")?.bytes).toEqual(new Uint8Array(0));
  });

  it("enforces entryLimit, markupLimit, and abort during native decompression without unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const bombPayload = new Uint8Array(64 * 1024 * 1024);
      const bombBytes = buildZip([
        {
          name: "bomb.bin",
          data: bombPayload,
          method: 8,
        },
      ]);
      await expect(
        boundedZip(bombBytes, 256 * 1024, { ratioFloor: 128 * 1024 * 1024 }),
      ).rejects.toMatchObject({
        code: "archive-expanded-too-large",
      });

      const xmlBytes = buildZip([
        {
          name: "doc.txt",
          data: new TextEncoder().encode("<a/><b/><c/><d/>"),
          method: 8,
        },
      ]);
      await expect(boundedZip(xmlBytes, 1024, { markupLimit: 3 })).rejects.toMatchObject({
        code: "archive-expanded-too-large",
      });

      const controller = new AbortController();
      const abortReason = new DOMException("cancelled", "AbortError");
      controller.abort(abortReason);
      await expect(boundedZip(bombBytes, 1024 * 1024, { signal: controller.signal })).rejects.toBe(
        abortReason,
      );

      const inFlightController = new AbortController();
      const inFlightReason = new DOMException("aborted mid-stream", "AbortError");
      const inFlight = boundedZip(bombBytes, 128 * 1024 * 1024, {
        totalLimit: 128 * 1024 * 1024,
        ratioFloor: 128 * 1024 * 1024,
        signal: inFlightController.signal,
      });
      inFlightController.abort(inFlightReason);
      await expect(inFlight).rejects.toBe(inFlightReason);

      await Promise.resolve();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("falls back to zip.js for trailing deflate junk and missing DecompressionStream, and rejects size mismatches", async () => {
    const encoder = new TextEncoder();

    const junkPayload = "trailing junk test ".repeat(20);
    const junkBytes = buildZip([
      {
        name: "junk.txt",
        data: encoder.encode(junkPayload),
        method: 8,
        trailingJunk: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      },
    ]);
    const junkFiles = await boundedZip(junkBytes);
    expect(new TextDecoder().decode(junkFiles.get("junk.txt")?.bytes)).toBe(junkPayload);

    const badSizeBytes = buildZip([
      {
        name: "wrong-size.txt",
        data: encoder.encode("hello world"),
        method: 8,
        overrideUncompSize: 99,
      },
    ]);
    await expect(boundedZip(badSizeBytes)).rejects.toThrow("Bug : uncompressed data size mismatch");

    const fallbackPayload = "without DecompressionStream";
    const fallbackBytes = buildZip([
      {
        name: "fallback.txt",
        data: encoder.encode(fallbackPayload),
        method: 8,
      },
    ]);
    vi.stubGlobal("DecompressionStream", undefined);
    try {
      const fallbackFiles = await boundedZip(fallbackBytes);
      expect(new TextDecoder().decode(fallbackFiles.get("fallback.txt")?.bytes)).toBe(
        fallbackPayload,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it.each([false, true])("opens a password-protected ZIP (ZipCrypto: %s)", async (zipCrypto) => {
  const { Uint8ArrayWriter, TextReader, ZipWriter } =
    await import("@zip.js/zip.js/index-native.js");
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  await writer.add("public.txt", new TextReader("Public"), {
    lastModDate: DateTime.toDateUtc(DateTime.makeUnsafe("2025-01-01T00:00:00.000Z")),
    rawLastModDate: (44 << 25) | (12 << 21) | (3 << 16) | (14 << 11) | (15 << 5) | 8,
  });
  await writer.add("secret.txt", new TextReader("Unlocked ZIP".repeat(30)), {
    password: "open me",
    zipCrypto,
  });
  const bytes = (await writer.close()).buffer;
  await expect(boundedZip(bytes)).rejects.toMatchObject({ code: "password-required" });
  await expect(boundedZip(bytes, undefined, { password: "wrong" })).rejects.toMatchObject({
    code: "password-incorrect",
  });
  const files = await boundedZip(bytes, undefined, { password: "open me" });
  expect(new TextDecoder().decode(files.get("public.txt")?.bytes)).toBe("Public");
  expect(files.get("public.txt")?.date.toISOString()).toBe("2024-12-03T14:15:16.000Z");
  expect(new TextDecoder().decode(files.get("secret.txt")?.bytes)).toBe("Unlocked ZIP".repeat(30));
  await expect(boundedZip(bytes, 50, { password: "open me" })).rejects.toMatchObject({
    code: "archive-expanded-too-large",
  });
});
