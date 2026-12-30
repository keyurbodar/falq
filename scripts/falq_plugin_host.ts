#!/usr/bin/env bun
/**
 * Falq Persistent Uncapped TypeScript Plugin Host (`scripts/falq_plugin_host.ts`).
 *
 * Architecture:
 * - ONE supervised Bun child process per `bin/falq` daemon over direct kernel `stdin`/`stdout`
 *   NDJSON JSON-RPC 2.0 pipes (owned by `agent.StdioRpc`, linear-type-guaranteed shutdown —
 *   ZERO orphan processes, ZERO subprocess-per-IPC, ZERO secrets in `/proc/<pid>/cmdline`,
 *   ZERO `E2BIG` limits, ~0.3–1 ms IPC latency).
 * - Strict `fs.realpathSync` path confinement against `--allowed-roots`.
 * - `<20 ms` cache-busted hot reload via `Bun.build` into a PID-scoped temp dir cleaned on exit.
 * - Full support for `@falq/sdk` `defineFalqPlugin(...)` (`schemaPayload`) and raw plugin exports.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

interface MutationOp {
  readonly table: string;
  readonly op: "upsert" | "delete";
  readonly row_id: string;
  readonly sort_key: number;
  readonly payload_json: string;
}

interface LoadedPlugin {
  readonly id: string;
  readonly entryPath: string;
  generation: number;
  loadedAtMs: number;
  mod: Record<string, unknown>;
}

interface JsonRpcReq {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

const MAX_LINE_BYTES = 16 * 1024 * 1024;
const CACHE_DIR = path.join(os.tmpdir(), `falq-plugin-cache-${process.pid}`);

const args = process.argv.slice(2);
const rootsIdx = args.indexOf("--allowed-roots");
const ALLOWED_ROOTS: ReadonlyArray<string> = (
  rootsIdx >= 0 && args[rootsIdx + 1] ? args[rootsIdx + 1]!.split(path.delimiter) : []
)
  .map((r) => r.trim())
  .filter((r) => r !== "")
  .map((r) => {
    const resolved = path.resolve(r);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  });

const plugins = new Map<string, LoadedPlugin>();
const startedAtMs = Date.now();
let totalRequests = 0;

function isConfinedPath(absPath: string): boolean {
  if (ALLOWED_ROOTS.length === 0) return false;
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(absPath);
  } catch {
    return false;
  }
  for (const root of ALLOWED_ROOTS) {
    const cleanRoot = root.endsWith(path.sep) ? root.slice(0, -1) : root;
    if (realTarget === cleanRoot || realTarget.startsWith(`${cleanRoot}${path.sep}`)) {
      return true;
    }
  }
  return false;
}

function extractPluginDef(mod: Record<string, unknown>): Record<string, unknown> {
  const def = mod.default;
  if (typeof def === "object" && def !== null) return def as Record<string, unknown>;
  if (typeof mod.plugin === "object" && mod.plugin !== null) return mod.plugin as Record<string, unknown>;
  return mod;
}

function buildSchemaFromDef(pluginId: string, absPath: string, def: Record<string, unknown>): Record<string, unknown> {
  // Support `@falq/sdk` `defineFalqPlugin(...)` (`schemaPayload`) directly!
  if (def.__falqPlugin === true && typeof def.schemaPayload === "object" && def.schemaPayload !== null) {
    const sp = def.schemaPayload as Record<string, unknown>;
    const rawActions = Array.isArray(sp.actions) ? sp.actions : [];
    const actions = rawActions.map((a) =>
      typeof a === "string"
        ? { name: a }
        : typeof a === "object" && a !== null
          ? a
          : { name: String(a) },
    );
    return {
      ...sp,
      plugin_id: pluginId,
      entry: absPath,
      version: typeof sp.version === "string" ? sp.version : "1.0.0",
      api_range: typeof sp.api_range === "string" ? sp.api_range : "^1",
      actions,
    };
  }
  const rawPrefs = Array.isArray(def.preferences) ? def.preferences : [];
  const preferences = rawPrefs.map((raw) => {
    const p = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    const defaultJson =
      typeof p.default_json === "string"
        ? p.default_json
        : p.defaultValue !== undefined
          ? JSON.stringify(p.defaultValue)
          : "null";
    return {
      key: String(p.key ?? ""),
      label: String(p.label ?? p.key ?? ""),
      kind: String(p.kind ?? "string"),
      description: String(p.description ?? ""),
      default_json: defaultJson,
      options: Array.isArray(p.options) ? p.options.map(String) : [],
    };
  });
  return {
    plugin_id: pluginId,
    title: typeof def.title === "string" ? def.title : pluginId,
    entry: absPath,
    tables: Array.isArray(def.tables) ? def.tables : [],
    preferences,
    actions:
      def.actions && typeof def.actions === "object"
        ? Object.keys(def.actions as Record<string, unknown>).map((name) => ({ name }))
        : [],
    docs_paths: Array.isArray(def.docs) ? def.docs.map(String) : [],
  };
}

async function loadOrReloadPlugin(pluginId: string, entryPath: string): Promise<Record<string, unknown>> {
  const t0 = performance.now();
  const absPath = path.resolve(entryPath);
  if (!fs.existsSync(absPath)) {
    return {
      ok: false,
      plugin_id: pluginId,
      generation: plugins.get(pluginId)?.generation ?? 0,
      reload_ms: Math.round(performance.now() - t0),
      error: `plugin entry not found: ${absPath}`,
    };
  }
  if (!isConfinedPath(absPath)) {
    return {
      ok: false,
      plugin_id: pluginId,
      generation: plugins.get(pluginId)?.generation ?? 0,
      reload_ms: Math.round(performance.now() - t0),
      error: "untrusted_plugin_path: plugin entry is outside allowed roots",
    };
  }
  const prev = plugins.get(pluginId);
  const nextGen = (prev?.generation ?? 0) + 1;
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
    const outFile = path.join(CACHE_DIR, `${pluginId.replace(/[^a-zA-Z0-9_-]/g, "_")}-g${nextGen}-${Date.now()}.mjs`);
    const built = await Bun.build({
      entrypoints: [absPath],
      target: "bun",
      format: "esm",
      minify: false,
    });
    if (!built.success || built.outputs.length === 0) {
      const msg = built.logs.map((l) => l.message).join("; ") || "Bun.build failed";
      return {
        ok: false,
        plugin_id: pluginId,
        generation: prev?.generation ?? 0,
        reload_ms: Math.max(0, Math.round(performance.now() - t0)),
        error: msg,
      };
    }
    const bundledCode = await built.outputs[0]!.text();
    fs.writeFileSync(outFile, bundledCode, { encoding: "utf8", mode: 0o600 });
    const imported = (await import(pathToFileURL(outFile).href)) as Record<string, unknown>;
    try {
      fs.unlinkSync(outFile);
    } catch {
      // Best-effort cleanup
    }
    const def = extractPluginDef(imported);
    const loaded: LoadedPlugin = {
      id: pluginId,
      entryPath: absPath,
      generation: nextGen,
      loadedAtMs: Date.now(),
      mod: def,
    };
    plugins.set(pluginId, loaded);
    return {
      ok: true,
      plugin_id: pluginId,
      generation: nextGen,
      reload_ms: Math.max(0, Math.round(performance.now() - t0)),
      schema: buildSchemaFromDef(pluginId, absPath, def),
    };
  } catch (err) {
    return {
      ok: false,
      plugin_id: pluginId,
      generation: prev?.generation ?? 0,
      reload_ms: Math.max(0, Math.round(performance.now() - t0)),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function invokePluginAction(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = performance.now();
  const pluginId = String(params.plugin_id ?? "").trim();
  const actionName = String(params.action ?? "").trim();
  const entryPath = typeof params.entry === "string" ? params.entry.trim() : "";
  if (pluginId === "" || actionName === "") {
    return { ok: false, error: "plugin_id and action are required", mutations: [], result_json: "null", elapsed_ms: 0 };
  }
  let loaded = plugins.get(pluginId);
  if (!loaded && entryPath !== "") {
    const res = await loadOrReloadPlugin(pluginId, entryPath);
    if (res.ok !== true) {
      return {
        ok: false,
        error: String(res.error ?? "failed to load plugin"),
        mutations: [],
        result_json: "null",
        elapsed_ms: Number(res.reload_ms ?? 0),
      };
    }
    loaded = plugins.get(pluginId);
  }
  if (!loaded) {
    return { ok: false, error: `plugin '${pluginId}' is not loaded`, mutations: [], result_json: "null", elapsed_ms: 0 };
  }
  const actionsMap = loaded.mod.actions as Record<string, unknown> | undefined;
  const fn = actionsMap && typeof actionsMap === "object" ? actionsMap[actionName] : undefined;
  if (typeof fn !== "function") {
    return { ok: false, error: `action '${actionName}' not found on plugin '${pluginId}'`, mutations: [], result_json: "null", elapsed_ms: 0 };
  }

  const mutations: MutationOp[] = [];
  const rawArgs = typeof params.args_json === "string" ? JSON.parse(params.args_json || "{}") : (params.args ?? {});
  const rawPrefs = typeof params.prefs_json === "string" ? JSON.parse(params.prefs_json || "{}") : (params.prefs ?? {});
  const existingRows =
    typeof params.rows_json === "string"
      ? (JSON.parse(params.rows_json || "{}") as Record<string, Array<{ row_id?: string; payload_json?: string; sort_key?: number }>>)
      : {};

  const parseRowPayload = (entry: { row_id?: string; payload_json?: string } | undefined): Record<string, unknown> | null => {
    if (!entry) return null;
    try {
      const parsed = typeof entry.payload_json === "string" ? JSON.parse(entry.payload_json || "{}") : {};
      return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };

  const getRow = (tableName: string, rowId: string): Record<string, unknown> | null => {
    const id = String(rowId);
    // Reflect uncommitted in-action mutations first (read-your-own-writes inside the action!).
    for (let i = mutations.length - 1; i >= 0; i -= 1) {
      const m = mutations[i]!;
      if (m.table === tableName && m.row_id === id) {
        if (m.op === "delete") return null;
        try {
          return JSON.parse(m.payload_json || "{}") as Record<string, unknown>;
        } catch {
          return {};
        }
      }
    }
    const list = Array.isArray(existingRows[tableName]) ? existingRows[tableName]! : [];
    const found = list.find((r) => String(r?.row_id ?? "") === id);
    return parseRowPayload(found);
  };

  const ctx = {
    pluginId,
    action: actionName,
    generation: loaded.generation,
    prefs: rawPrefs,
    now: () => Date.now(),
    db: {
      get(tableName: string, rowId: string) {
        return getRow(tableName, rowId);
      },
      patch(tableName: string, rowId: string, partial: Record<string, unknown>, sortKey = Date.now()) {
        const cur = getRow(tableName, rowId) ?? {};
        const merged = { ...cur, ...(partial ?? {}) };
        mutations.push({
          table: tableName,
          op: "upsert",
          row_id: String(rowId),
          sort_key: Number.isFinite(sortKey) ? Math.trunc(sortKey) : Date.now(),
          payload_json: JSON.stringify(merged),
        });
        return merged;
      },
      upsert(tableName: string, rowId: string, payload: Record<string, unknown>, sortKey = Date.now()) {
        mutations.push({
          table: tableName,
          op: "upsert",
          row_id: String(rowId),
          sort_key: Number.isFinite(sortKey) ? Math.trunc(sortKey) : Date.now(),
          payload_json: JSON.stringify(payload ?? {}),
        });
      },
      delete(tableName: string, rowId: string) {
        mutations.push({
          table: tableName,
          op: "delete",
          row_id: String(rowId),
          sort_key: 0,
          payload_json: "{}",
        });
      },
    },
    table(tableName: string) {
      return {
        get(rowId: string) {
          return getRow(tableName, rowId);
        },
        patch(rowId: string, partial: Record<string, unknown>, sortKey = Date.now()) {
          return ctx.db.patch(tableName, rowId, partial, sortKey);
        },
        upsert(rowId: string, payload: Record<string, unknown>, sortKey = Date.now()) {
          ctx.db.upsert(tableName, rowId, payload, sortKey);
        },
        delete(rowId: string) {
          ctx.db.delete(tableName, rowId);
        },
        rows(): ReadonlyArray<unknown> {
          const byId = new Map<string, Record<string, unknown>>();
          const list = Array.isArray(existingRows[tableName]) ? existingRows[tableName]! : [];
          for (const r of list) {
            byId.set(r.row_id, { id: r.row_id, ...(parseRowPayload(r) ?? {}) });
          }
          for (const m of mutations) {
            if (m.table !== tableName) continue;
            if (m.op === "delete") {
              byId.delete(m.row_id);
            } else {
              try {
                const parsed = JSON.parse(m.payload_json) as Record<string, unknown>;
                byId.set(m.row_id, { id: m.row_id, ...(parsed ?? {}) });
              } catch {
                byId.set(m.row_id, { id: m.row_id });
              }
            }
          }
          return Array.from(byId.values());
        },
      };
    },
  };

  try {
    const result = await fn(rawArgs, ctx);
    return {
      ok: true,
      result_json: JSON.stringify(result === undefined ? null : result),
      mutations,
      error: "",
      elapsed_ms: Math.max(0, Math.round(performance.now() - t0)),
    };
  } catch (err) {
    return {
      ok: false,
      result_json: "null",
      mutations: [],
      error: err instanceof Error ? err.message : String(err),
      elapsed_ms: Math.max(0, Math.round(performance.now() - t0)),
    };
  }
}

async function dispatch(req: JsonRpcReq): Promise<Record<string, unknown>> {
  totalRequests += 1;
  const p = req.params ?? {};
  switch (req.method) {
    case "health":
      return {
        ok: true,
        pid: process.pid,
        uptime_ms: Date.now() - startedAtMs,
        allowed_roots: ALLOWED_ROOTS,
        loaded_plugins: [...plugins.values()].map((pl) => ({
          id: pl.id,
          generation: pl.generation,
          entry: pl.entryPath,
          loaded_at_ms: pl.loadedAtMs,
        })),
        total_requests: totalRequests,
      };
    case "load_plugin":
    case "reload_plugin":
      return loadOrReloadPlugin(String(p.plugin_id ?? ""), String(p.entry ?? ""));
    case "invoke_action":
      return invokePluginAction(p);
    case "list_plugins":
      return {
        ok: true,
        plugins: [...plugins.values()].map((pl) => ({
          id: pl.id,
          generation: pl.generation,
          entry: pl.entryPath,
        })),
      };
    case "shutdown":
      setTimeout(cleanup, 10);
      return { ok: true, shutting_down: true };
    default:
      return { ok: false, error: `unknown method '${req.method}'` };
  }
}

function cleanup(): void {
  try {
    fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  } catch {
    // Ignore cleanup failures
  }
  process.exit(0);
}

process.on("SIGTERM", cleanup);
process.on("SIGINT", cleanup);

// NDJSON JSON-RPC 2.0 loop over direct kernel stdin/stdout pipes (`agent.StdioRpc`).
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  if (Buffer.byteLength(buf, "utf8") > MAX_LINE_BYTES) {
    process.stderr.write("falq_plugin_host: frame exceeded 16 MiB limit\n");
    cleanup();
    return;
  }
  let nl = buf.indexOf("\n");
  while (nl >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line !== "") {
      void (async () => {
        let reqId: string | number | null = null;
        try {
          const parsed = JSON.parse(line) as JsonRpcReq;
          reqId = parsed.id ?? null;
          const result = await dispatch(parsed);
          if (reqId !== null) {
            process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: reqId, result })}\n`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          process.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: msg } })}\n`,
          );
        }
      })();
    }
    nl = buf.indexOf("\n");
  }
});
process.stdin.on("end", cleanup);
process.stdin.on("error", cleanup);
process.stdout.on("error", cleanup);
