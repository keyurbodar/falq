import { boundedZip } from "@t3tools/client-runtime/zip/bounded-zip";
import { isZipError } from "@t3tools/client-runtime/zip/error";
import { OFFICE_PREVIEW_MAX_BYTES, type OfficeWorkerRequest } from "./officePreviewProtocol";
import { isPreviewError, PreviewError } from "./previewFailure";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesToBase64(bytes: Uint8Array): string {
  const withToBase64 = bytes as Uint8Array & { toBase64?: () => string };
  if (typeof withToBase64.toBase64 === "function") return withToBase64.toBase64();
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export class OfficeArchiveEntry {
  private readonly data: Uint8Array | string;

  constructor(data: Uint8Array | string) {
    this.data = data;
  }

  async(type: "uint8array"): Promise<Uint8Array<ArrayBuffer>>;
  async(type: "arraybuffer"): Promise<ArrayBuffer>;
  async(type: "string"): Promise<string>;
  async(type: "base64"): Promise<string>;
  async async(
    type: "uint8array" | "arraybuffer" | "string" | "base64",
  ): Promise<Uint8Array<ArrayBuffer> | ArrayBuffer | string> {
    if (type === "string") {
      return typeof this.data === "string" ? this.data : textDecoder.decode(this.data);
    }
    const bytes: Uint8Array<ArrayBuffer> =
      typeof this.data === "string"
        ? textEncoder.encode(this.data)
        : this.data.buffer instanceof ArrayBuffer
          ? (this.data as Uint8Array<ArrayBuffer>)
          : new Uint8Array(this.data);
    if (type === "uint8array") return bytes;
    if (type === "arraybuffer") {
      return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer
        : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
    return bytesToBase64(bytes);
  }
}

export class OfficeArchive {
  private readonly entries = new Map<string, OfficeArchiveEntry>();

  file(path: string): OfficeArchiveEntry | null;
  file(path: string, data: Uint8Array | string, _options?: { createFolders?: boolean }): this;
  file(path: string, data?: Uint8Array | string): OfficeArchiveEntry | null | this {
    if (data === undefined) {
      return this.entries.get(path) ?? null;
    }
    this.entries.set(path, new OfficeArchiveEntry(data));
    return this;
  }
}

export function officeXmlDecoder(bytes: Uint8Array) {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0x3c && bytes[1] === 0))
    return new TextDecoder("utf-16le");
  if ((bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0 && bytes[1] === 0x3c))
    return new TextDecoder("utf-16be");
  const declaration = textDecoder.decode(bytes.subarray(0, 256));
  return new TextDecoder(/^<\?xml\s[^?]*\bencoding\s*=\s*["']([^"']+)["']/i.exec(declaration)?.[1]);
}

function officeXml(bytes: Uint8Array) {
  // Repacked XML is UTF-8, regardless of the source part's encoding.
  return officeXmlDecoder(bytes)
    .decode(bytes)
    .replace(/^(<\?xml\s[^?]*\bencoding\s*=\s*)["'][^"']+["']/i, '$1"UTF-8"');
}

// Section properties terminate the section they describe, so the kept prefix
// may depend on a paragraph or body section beyond the retained input window.
export async function boundedArchive(
  input: Extract<OfficeWorkerRequest, { type: "open" }>,
  password?: string,
): Promise<OfficeArchive> {
  const { bytes } = input;
  const openDocument = input.kind === "odt" || input.kind === "ods" || input.kind === "odp";
  const entryLimit = input.kind === "epub" ? 8192 : 2048;
  let files: Awaited<ReturnType<typeof boundedZip>>;
  try {
    files = await boundedZip(bytes, OFFICE_PREVIEW_MAX_BYTES, {
      password,
      maxEntries: entryLimit,
      maxFileBytes: Infinity,
      totalLimit: OFFICE_PREVIEW_MAX_BYTES,
      xmlLimit: 8 * 1024 * 1024,
      ratioFloor: OFFICE_PREVIEW_MAX_BYTES,
    });
  } catch (cause) {
    if (isPreviewError(cause)) throw cause;
    if (isZipError(cause)) {
      if (cause.code === "archive-expanded-too-large") {
        throw new PreviewError({ code: "office-too-large-expanded" });
      }
      if (cause.code === "archive-too-many-entries") {
        throw new PreviewError({ code: "office-too-many-entries" });
      }
      throw cause;
    }
    throw new PreviewError({ code: "office-invalid" });
  }
  if (files.size > entryLimit) throw new PreviewError({ code: "office-too-many-entries" });
  const archive = new OfficeArchive();
  let total = 0;
  for (const [path, file] of files) {
    if (file.directory) continue;
    const isXmlEntry = path.toLowerCase().endsWith(".xml");
    total += file.bytes.length;
    if (total > OFFICE_PREVIEW_MAX_BYTES || (isXmlEntry && file.bytes.length > 8 * 1024 * 1024)) {
      throw new PreviewError({ code: "office-too-large-expanded" });
    }
    // OpenDocument can store ciphertext in an XML part, including content.xml.
    archive.file(
      path,
      !openDocument && /\.(?:xml|rels)$/i.test(path) ? officeXml(file.bytes) : file.bytes,
    );
  }
  return archive;
}
