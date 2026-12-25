import { assertJsonValue, type JsonValue, type KvEntry, type MarkTarget } from "@falq/sdk";

import type { ExtensionErrorReport } from "./crashGuard";

// Falq's extension endpoints. The server takes the extension's identity from the path and checks
// its [caps] itself; nothing here is a security boundary.
//
//   POST   /api/v1/extensions/errors             ExtensionErrorReport
//   POST   /api/v1/extensions/{id}/rpc           {method, params} -> {ok: true, result}
//   *      /api/v1/extensions/{id}/http/{path}   passed to on_http
//   GET    /api/v1/extensions/{id}/kv?prefix=    -> {entries: [{key, value}]}
//   GET    /api/v1/extensions/{id}/kv/{key}      -> {value}, or 404
//   PUT    /api/v1/extensions/{id}/kv/{key}      {value}
//   DELETE /api/v1/extensions/{id}/kv/{key}
//   GET    /api/v1/extensions/{id}/marks/{kind}/{entity}         -> {marks: {name: value}}
//   PUT    /api/v1/extensions/{id}/marks/{kind}/{entity}/{name}  {value}
//   DELETE /api/v1/extensions/{id}/marks/{kind}/{entity}/{name}

const FORBIDDEN_HEADERS = ["authorization", "cookie", "proxy-authorization"];
const segment = encodeURIComponent;

export class ExtensionRequestError extends Error {
  override readonly name = "ExtensionRequestError";
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface ExtensionTransportOptions {
  /** Origin of the Falq server; leave out for this page's own. */
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
}

export interface ExtensionTransport {
  readonly rpc: (
    extId: string,
    method: string,
    params: JsonValue,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly http: (extId: string, path: string, init?: RequestInit) => Promise<Response>;
  readonly kvGet: (extId: string, key: string) => Promise<JsonValue | null>;
  readonly kvSet: (extId: string, key: string, value: JsonValue) => Promise<void>;
  readonly kvDelete: (extId: string, key: string) => Promise<void>;
  readonly kvList: (extId: string, prefix: string) => Promise<readonly KvEntry[]>;
  readonly marksGet: (
    extId: string,
    target: MarkTarget,
  ) => Promise<Readonly<Record<string, JsonValue>>>;
  readonly markSet: (
    extId: string,
    target: MarkTarget,
    name: string,
    value: JsonValue,
  ) => Promise<void>;
  readonly markDelete: (extId: string, target: MarkTarget, name: string) => Promise<void>;
  readonly reportError: (report: ExtensionErrorReport) => Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function failure(status: number, body: unknown): ExtensionRequestError {
  const { code, message, error } = isRecord(body) ? body : {};
  const text = [message, error].find((value) => typeof value === "string");
  return new ExtensionRequestError(
    status,
    typeof code === "string" ? code : `http_${status}`,
    typeof text === "string" ? text : `Falq answered with HTTP ${status}.`,
  );
}

export function createExtensionTransport({
  baseUrl = "",
  fetch = (input, init) => globalThis.fetch(input, init),
}: ExtensionTransportOptions = {}): ExtensionTransport {
  const root = `${baseUrl.replace(/\/+$/, "")}/api/v1/extensions`;

  const send = async (url: string, method: string, body?: unknown, signal?: AbortSignal) => {
    const response = await fetch(url, {
      method,
      credentials: "same-origin",
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw failure(response.status, await readJson(response));
    return response;
  };
  const kvUrl = (extId: string, key: string) => `${root}/${segment(extId)}/kv/${segment(key)}`;
  const marksUrl = (extId: string, { kind, id }: MarkTarget) =>
    `${root}/${segment(extId)}/marks/${segment(kind)}/${segment(id)}`;

  return {
    rpc: async (extId, method, params, signal) => {
      assertJsonValue(params, `rpc "${method}" params`);
      const response = await send(
        `${root}/${segment(extId)}/rpc`,
        "POST",
        { method, params },
        signal,
      );
      const body = await readJson(response);
      if (!isRecord(body) || body.ok !== true) throw failure(response.status, body);
      return body.result ?? null;
    },
    http: async (extId, path, init = {}) => {
      const prefix = `${root}/${segment(extId)}/http/`;
      // The URL parser resolves `..` and its encoded spellings, so what is checked is what is sent.
      const base = new URL(prefix, globalThis.location?.href ?? "http://falq.invalid/");
      const url = new URL(`./${path.replace(/^\/+/, "")}`, base);
      if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) {
        throw new TypeError(`"${path}" leaves the extension's own HTTP routes.`);
      }
      const headers = new Headers(init.headers);
      for (const name of FORBIDDEN_HEADERS) headers.delete(name);
      return fetch(url.href, { ...init, headers, credentials: "same-origin" });
    },
    kvGet: async (extId, key) => {
      try {
        const body = await readJson(await send(kvUrl(extId, key), "GET"));
        return isRecord(body) ? ((body.value ?? null) as JsonValue) : null;
      } catch (error) {
        if (error instanceof ExtensionRequestError && error.status === 404) return null;
        throw error;
      }
    },
    kvSet: async (extId, key, value) => {
      assertJsonValue(value, `kv "${key}"`);
      await send(kvUrl(extId, key), "PUT", { value });
    },
    kvDelete: async (extId, key) => {
      await send(kvUrl(extId, key), "DELETE");
    },
    kvList: async (extId, prefix) => {
      const url = `${root}/${segment(extId)}/kv?prefix=${segment(prefix)}`;
      const body = await readJson(await send(url, "GET"));
      return isRecord(body) && Array.isArray(body.entries) ? (body.entries as KvEntry[]) : [];
    },
    marksGet: async (extId, target) => {
      const body = await readJson(await send(marksUrl(extId, target), "GET"));
      return isRecord(body) && isRecord(body.marks)
        ? (body.marks as Record<string, JsonValue>)
        : {};
    },
    markSet: async (extId, target, name, value) => {
      assertJsonValue(value, `mark "${name}"`);
      await send(`${marksUrl(extId, target)}/${segment(name)}`, "PUT", { value });
    },
    markDelete: async (extId, target, name) => {
      await send(`${marksUrl(extId, target)}/${segment(name)}`, "DELETE");
    },
    reportError: async (report) => {
      await send(`${root}/errors`, "POST", report);
    },
  };
}
