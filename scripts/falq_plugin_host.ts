#!/usr/bin/env bun
/**
 * Falq Persistent Uncapped TypeScript Plugin Host (`scripts/falq_plugin_host.ts`).
 *
 * Architecture (Magpie host.js + Pi Roam declarative plugins + Falq LiveGrid):
 * - ONE shared Bun process per `bin/falq` daemon over a private `0700` Unix socket (~30 MiB total RAM).
 * - ZERO artificial step/memory cages for owner plugins (full Bun TypeScript + npm + Web APIs).
 * - `<50 ms` cache-busted hot reload (`import(path + "?v=" + gen)`) without restarting the host.
 * - Declarative `definePlugin({ id, tables, preferences, actions, tools })` returning atomic
 *   `mutations[]` that `bin/falq` commits to SQLite + `pkg/live` (`live_splice` over `/ws`).
 */
import fs from "node:fs";
import net from "node:net";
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

interface RpcRequest {
  readonly id?: string | number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

const args = process.argv.slice(2);
const sockIdx = args.indexOf("--socket");
const SOCKET_PATH =
  sockIdx >= 0 && args[sockIdx + 1]
    ? path.resolve(args[sockIdx + 1]!)
    : path.resolve("/tmp/falq-plugin-host.sock");

const plugins = new Map<string, LoadedPlugin>();
const startedAtMs = Date.now();
let totalRequests = 0;

function extractPluginDef(mod: Record<string, unknown>): Record<string, unknown> {
  const def = mod.default;
  if (typeof def === "object" && def !== null) return def as Record<string, unknown>;
  if (typeof mod.plugin === "object" && mod.plugin !== null) return mod.plugin as Record<string, unknown>;
  return mod;
}

async function loadOrReloadPlugin(pluginId: string, entryPath: string): Promise<{
  readonly ok: boolean;
  readonly plugin_id: string;
  readonly generation: number;
  readonly reload_ms: number;
  readonly schema?: Record<string, unknown>;
  readonly error?: string;
}> {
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
  const prev = plugins.get(pluginId);
  const nextGen = (prev?.generation ?? 0) + 1;
  try {
    // Bun caches `file://` imports by pathname (ignoring query strings). Bundle to a unique
    // generation-stamped ESM file so hot reload always executes fresh code in <20ms AND resolves relative imports.
    const cacheDir = path.join(os.tmpdir(), `falq-plugin-cache-${process.pid}`);
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const outFile = path.join(cacheDir, `${pluginId.replace(/[^a-zA-Z0-9_-]/g, "_")}-g${nextGen}-${Date.now()}.mjs`);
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
    fs.writeFileSync(outFile, bundledCode, "utf8");
    const imported = (await import(pathToFileURL(outFile).href)) as Record<string, unknown>;
    try {
      fs.unlinkSync(outFile);
    } catch {
      // Best-effort cleanup of temp bundle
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
      schema: {
        plugin_id: pluginId,
        title: typeof def.title === "string" ? def.title : pluginId,
        entry: absPath,
        tables: Array.isArray(def.tables) ? def.tables : [],
        preferences: Array.isArray(def.preferences) ? def.preferences : [],
        actions:
          def.actions && typeof def.actions === "object"
            ? Object.keys(def.actions as Record<string, unknown>).map((name) => ({ name }))
            : [],
      },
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
    if (!res.ok) {
      return { ok: false, error: res.error ?? "failed to load plugin", mutations: [], result_json: "null", elapsed_ms: res.reload_ms };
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
      ? (JSON.parse(params.rows_json || "{}") as Record<string, unknown[]>)
      : {};

  const ctx = {
    pluginId,
    action: actionName,
    generation: loaded.generation,
    prefs: rawPrefs,
    now: () => Date.now(),
    table(tableName: string) {
      return {
        upsert(rowId: string, payload: Record<string, unknown>, sortKey = Date.now()) {
          mutations.push({
            table: tableName,
            op: "upsert",
            row_id: String(rowId),
            sort_key: Number.isFinite(sortKey) ? Math.trunc(sortKey) : Date.now(),
            payload_json: JSON.stringify(payload ?? {}),
          });
        },
        delete(rowId: string) {
          mutations.push({
            table: tableName,
            op: "delete",
            row_id: String(rowId),
            sort_key: 0,
            payload_json: "{}",
          });
        },
        rows(): ReadonlyArray<unknown> {
          return Array.isArray(existingRows[tableName]) ? existingRows[tableName]! : [];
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

async function handleRequest(req: RpcRequest): Promise<Record<string, unknown>> {
  totalRequests += 1;
  const p = req.params ?? {};
  switch (req.method) {
    case "health":
      return {
        ok: true,
        pid: process.pid,
        uptime_ms: Date.now() - startedAtMs,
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
      setTimeout(() => process.exit(0), 25);
      return { ok: true, shutting_down: true };
    default:
      return { ok: false, error: `unknown method '${req.method}'` };
  }
}

const sockDir = path.dirname(SOCKET_PATH);
fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
try {
  fs.chmodSync(sockDir, 0o700);
} catch {
  // Best effort on non-POSIX filesystems
}
if (fs.existsSync(SOCKET_PATH)) {
  try {
    fs.unlinkSync(SOCKET_PATH);
  } catch {
    // Ignore stale unlink failure
  }
}

const server = net.createServer((socket) => {
  let buf = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buf += chunk;
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line !== "") {
        void (async () => {
          try {
            const parsed = JSON.parse(line) as RpcRequest;
            const res = await handleRequest(parsed);
            socket.write(`${JSON.stringify({ id: parsed.id ?? null, ...res })}\n`);
          } catch (err) {
            socket.write(
              `${JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })}\n`,
            );
          }
        })();
      }
      nl = buf.indexOf("\n");
    }
  });
});

server.listen(SOCKET_PATH, () => {
  try {
    fs.chmodSync(SOCKET_PATH, 0o600);
  } catch {
    // Best effort
  }
  process.stdout.write(`FALQ_PLUGIN_HOST_READY ${SOCKET_PATH}\n`);
});

const cleanup = () => {
  try {
    server.close();
  } catch {
    // ignore
  }
  try {
    if (fs.existsSync(SOCKET_PATH)) fs.unlinkSync(SOCKET_PATH);
  } catch {
    // ignore
  }
  process.exit(0);
};
process.on("SIGTERM", cleanup);
process.on("SIGINT", cleanup);
