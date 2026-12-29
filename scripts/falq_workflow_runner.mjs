#!/usr/bin/env bun
/**
 * Falq / T3 Durable Workflow JS/TS Validator & Runner.
 * Zero-dependency ESM bridge supporting:
 *   --validate <file>
 *   --run <file> --url <falq_url> --run-id <id> [--workflow <name>] [--payload <json>]
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function parseArgs(argv) {
  const out = {
    mode: "",
    file: "",
    url: "",
    runId: "",
    workflow: "",
    payload: "{}",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--validate" && i + 1 < argv.length) {
      out.mode = "validate";
      out.file = argv[++i];
    } else if (a === "--run" && i + 1 < argv.length) {
      out.mode = "run";
      out.file = argv[++i];
    } else if (a === "--url" && i + 1 < argv.length) {
      out.url = argv[++i];
    } else if (a === "--run-id" && i + 1 < argv.length) {
      out.runId = argv[++i];
    } else if (a === "--workflow" && i + 1 < argv.length) {
      out.workflow = argv[++i];
    } else if (a === "--payload" && i + 1 < argv.length) {
      out.payload = argv[++i];
    }
  }
  return out;
}

function extractLineFromError(err, targetFile) {
  if (!err) return 0;
  if (typeof err.line === "number" && err.line > 0) return err.line;
  const stack = String(err.stack || err.message || "");
  const base = path.basename(targetFile || "");
  for (const rawLine of stack.split("\n")) {
    if (base && !rawLine.includes(base)) continue;
    const m = rawLine.match(/:(\d+)(?::\d+)?\)?\s*$/);
    if (m) return Number(m[1]) || 0;
  }
  const fallback = stack.match(/:(\d+):\d+/);
  return fallback ? Number(fallback[1]) || 0 : 0;
}

function createSchemaShim() {
  const make = (kind, extra = {}) => ({ _tag: "Schema", kind, ...extra });
  return {
    String: make("string"),
    Number: make("number"),
    Boolean: make("boolean"),
    Unknown: make("unknown"),
    Literal: (...values) => make("literal", { values }),
    Array: (item) => make("array", { item }),
    Struct: (fields) => make("struct", { fields }),
    optional: (inner) => make("optional", { inner }),
  };
}

function createEffectShim() {
  return {
    succeed: (value) => Promise.resolve(value),
    fail: (error) => Promise.reject(error instanceof Error ? error : new Error(String(error))),
    tryPromise: (fn) => Promise.resolve().then(fn),
    sync: (fn) => Promise.resolve().then(fn),
    gen: (genFn) => {
      const it = genFn();
      const drive = (next) => {
        if (next.done) return Promise.resolve(next.value);
        return Promise.resolve(next.value).then(
          (v) => drive(it.next(v)),
          (e) => drive(it.throw(e)),
        );
      };
      return drive(it.next());
    },
  };
}

function installGlobals(mode, opts, registry, problems, filePath) {
  const baseUrl = (opts.url || "").replace(/\/+$/, "");
  const runId = opts.runId || "";

  async function rpc(subpath, body) {
    if (mode !== "run" || !baseUrl || !runId) {
      return { ok: true, stub: true, subpath, body };
    }
    const res = await fetch(`${baseUrl}/api/v1/workflows/runs/${encodeURIComponent(runId)}${subpath}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
    if (!res.ok) {
      throw new Error(parsed?.error || `Falq workflow RPC ${subpath} failed (${res.status})`);
    }
    return parsed;
  }

  function workflow(nameOrDef, optsOrFn, maybeFn) {
    let name = "";
    let version = 1;
    let title = "";
    let triggers = [];
    let handler = null;

    if (typeof nameOrDef === "string") {
      name = nameOrDef.trim();
      if (typeof optsOrFn === "function") {
        handler = optsOrFn;
      } else if (optsOrFn && typeof optsOrFn === "object") {
        version = typeof optsOrFn.version === "number" ? optsOrFn.version : 1;
        title = typeof optsOrFn.title === "string" ? optsOrFn.title : "";
        triggers = Array.isArray(optsOrFn.triggers) ? optsOrFn.triggers.map(String) : [];
        handler = typeof maybeFn === "function" ? maybeFn : optsOrFn.run || optsOrFn.execute || null;
      }
    } else if (nameOrDef && typeof nameOrDef === "object") {
      name = typeof nameOrDef.name === "string" ? nameOrDef.name.trim() : "";
      version = typeof nameOrDef.version === "number" ? nameOrDef.version : 1;
      title = typeof nameOrDef.title === "string" ? nameOrDef.title : "";
      triggers = Array.isArray(nameOrDef.triggers) ? nameOrDef.triggers.map(String) : [];
      handler = typeof optsOrFn === "function" ? optsOrFn : nameOrDef.run || nameOrDef.execute || null;
    }

    if (!name) {
      problems.push({ message: "workflow name must be a non-empty string", file: filePath, line: 0 });
      return null;
    }
    if (!Number.isInteger(version) || version < 1) {
      problems.push({ message: `workflow '${name}' has invalid version: ${version}`, file: filePath, line: 0 });
      return null;
    }
    if (typeof handler !== "function") {
      problems.push({ message: `workflow '${name}' is missing an execution handler function`, file: filePath, line: 0 });
      return null;
    }
    const tag = `${name}@${version}`;
    if (registry.some((r) => r.tag === tag)) {
      problems.push({ message: `duplicate workflow registration '${tag}'`, file: filePath, line: 0 });
      return null;
    }
    const entry = { name, version, tag, title, triggers, handler };
    registry.push(entry);
    return entry;
  }

  async function step(name, fnOrOpts) {
    if (mode !== "run") return undefined;
    const payload = typeof fnOrOpts === "function" ? { name } : { name, ...(fnOrOpts || {}) };
    const existing = await rpc("/steps/begin", payload);
    if (existing?.replayed) return existing.result;
    try {
      const value = typeof fnOrOpts === "function" ? await fnOrOpts() : existing?.result;
      await rpc("/steps/complete", { name, result: value ?? null });
      return value;
    } catch (err) {
      await rpc("/steps/fail", { name, error: String(err?.message || err) });
      throw err;
    }
  }

  async function agent(name, promptOrOpts) {
    const body = typeof promptOrOpts === "string" ? { name, prompt: promptOrOpts } : { name, ...(promptOrOpts || {}) };
    return rpc("/steps/agent", body);
  }

  async function ask(name, request) {
    return rpc("/deferreds/ask", { name, request: request ?? {} });
  }

  async function wait(name, optsObj) {
    return rpc("/deferreds/wait", { name, ...(optsObj || {}) });
  }

  async function sleep(name, durationMs) {
    return rpc("/clocks/sleep", { name, duration_ms: Number(durationMs) || 0 });
  }

  async function queue(pool, maxConcurrency = 1) {
    return rpc("/pools/acquire", { pool: String(pool || "default"), max_concurrency: Number(maxConcurrency) || 1 });
  }

  async function compensate(stepName, action) {
    return rpc("/compensations/push", { step_name: stepName, action: action ?? {} });
  }

  async function stop(reason = "") {
    const err = new Error(reason || "workflow stopped");
    err._falqStop = true;
    await rpc("/stop", { reason });
    throw err;
  }

  const Schema = createSchemaShim();
  const Effect = createEffectShim();
  const api = { workflow, step, agent, ask, sleep, wait, queue, stop, compensate, Schema, Effect };

  Object.assign(globalThis, api, { Falq: api, T3: api });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.mode || !args.file) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        workflows: [],
        problems: [{ message: "usage: falq_workflow_runner.mjs (--validate|--run) <file>", file: "", line: 0 }],
      }) + "\n",
    );
    process.exit(1);
  }

  const resolved = path.resolve(args.file);
  if (!fs.existsSync(resolved)) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        workflows: [],
        problems: [{ message: `workflow file not found: ${args.file}`, file: args.file, line: 0 }],
      }) + "\n",
    );
    process.exit(1);
  }

  const registry = [];
  const problems = [];
  installGlobals(args.mode, args, registry, problems, args.file);

  try {
    await import(pathToFileURL(resolved).href);
  } catch (err) {
    problems.push({
      message: String(err?.message || err),
      file: args.file,
      line: extractLineFromError(err, resolved),
    });
  }

  if (args.mode === "validate") {
    if (problems.length === 0 && registry.length === 0) {
      problems.push({
        message: "no workflow() definitions registered in file",
        file: args.file,
        line: 0,
      });
    }
    const ok = problems.length === 0;
    process.stdout.write(
      JSON.stringify({
        ok,
        workflows: registry.map((r) => r.tag),
        problems,
      }) + "\n",
    );
    process.exit(ok ? 0 : 1);
  }

  // --run mode
  if (problems.length > 0) {
    process.stdout.write(JSON.stringify({ ok: false, problems }) + "\n");
    process.exit(1);
  }
  const selected = args.workflow
    ? registry.find((r) => r.name === args.workflow || r.tag === args.workflow)
    : registry[0];
  if (!selected) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: `workflow '${args.workflow || "(default)"}' not found` }) + "\n",
    );
    process.exit(1);
  }

  let payload = {};
  try {
    payload = JSON.parse(args.payload || "{}");
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: `invalid payload JSON: ${err?.message || err}` }) + "\n");
    process.exit(1);
  }

  try {
    const result = await selected.handler(payload);
    process.stdout.write(JSON.stringify({ ok: true, workflow: selected.tag, result: result ?? null }) + "\n");
    process.exit(0);
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        workflow: selected.tag,
        stopped: Boolean(err?._falqStop),
        error: String(err?.message || err),
      }) + "\n",
    );
    process.exit(1);
  }
}

main();
