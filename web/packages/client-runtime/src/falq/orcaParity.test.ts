/**
 * Comprehensive mock-HTTP unit tests for Wave A, B, C, D Orca Parity endpoints,
 * `orcaParityHandlers`, `makeFalqMethods` wiring, `validateDeclarativePanel`,
 * and `deriveWcagThemePreview`.
 */
import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";

import {
  deriveWcagThemePreview,
  resolveSemanticToken,
  validateDeclarativePanel,
} from "../plugins/declarativeUi.ts";
import { makeFalqClient } from "./client.ts";
import { projectRow, threadRow } from "./falqTestServer.ts";
import { falqDescriptor } from "./mapping.ts";
import { makeFalqMethods } from "./methods.ts";
import { ORCA_PARITY_RPC_METHODS, orcaParityHandlers } from "./orcaParity.ts";
import { FalqStore } from "./store.ts";
import type { FalqTerminals } from "./terminals.ts";
import { parseFalqBootstrap } from "./wire.ts";

interface RecordedRequest {
  readonly method: string;
  readonly pathname: string;
  readonly search: string;
  readonly body: unknown;
}

type MockResponder = (
  req: RecordedRequest,
) => { readonly status?: number; readonly body: unknown } | undefined;

function makeMockHarness(responder: MockResponder) {
  const requests: Array<RecordedRequest> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    const method = (init?.method ?? "GET").toUpperCase();
    let parsedBody: unknown = undefined;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = init.body;
      }
    }
    const recorded: RecordedRequest = {
      method,
      pathname: url.pathname,
      search: url.search,
      body: parsedBody,
    };
    requests.push(recorded);
    const match = responder(recorded);
    if (match === undefined) {
      return new Response(
        JSON.stringify({ code: "not_found", message: `Unmocked ${method} ${url.pathname}` }),
        { status: 404, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify(match.body), {
      status: match.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };

  const client = makeFalqClient({
    httpBaseUrl: "http://falq.test",
    token: "test-token",
    fetch: mockFetch,
  });
  const descriptor = falqDescriptor("http://falq.test", {
    engine: "blood",
    status: "ok",
    version: "1.0.0",
    environment_id: "env-test",
  });
  const store = new FalqStore(descriptor, () => 1_735_000_000_000);
  store.applyBootstrap(
    parseFalqBootstrap({
      epoch: "ep-1",
      server_time_ms: 1_735_000_000_000,
      sequence: 1,
      os: "linux",
      projects: [projectRow("proj-1", { name: "falq", path: "/repo/falq" })],
      threads: [threadRow("thr-1", { project_id: "proj-1", title: "Test thread" })],
      pending_turns: [],
      pending_requests: [],
      subagents: [],
      machines: [],
      models: [],
      harnesses: [{ id: "adk", driver: "builtin", binary: "", installed: true, path: "" }],
      commands: [],
    }),
  );

  const handlers = orcaParityHandlers({ client });
  const methods = makeFalqMethods({
    client,
    store,
    terminals: {} as unknown as FalqTerminals,
    delivered: new Set<string>(),
    openThread: () => Effect.succeed(true),
    assetUrl: (path) => Effect.succeed(`http://falq.test${path}`),
    run: () => {},
    onEvent: () => {},
    saveSettings: () => {},
    saveProjectFields: () => {},
  });

  return { client, handlers, methods, requests };
}

describe("Orca Parity Client-Runtime RPC & HTTP Wiring", () => {
  it("wires all Review Annotation endpoints (GET/POST/PATCH/DELETE/reanchor/send-batch)", async () =>
    Effect.runPromise(
      Effect.gen(function* () {
      const { handlers, methods, requests } = makeMockHarness((req) => {
        if (req.method === "GET" && req.pathname === "/api/v1/review/annotations") {
          return {
            body: {
              annotations: [
                {
                  id: "ann-1",
                  thread_id: "thr-1",
                  file_path: "src/app.ts",
                  start_line: 10,
                  end_line: 14,
                  body: "Check null case",
                  status: "open",
                },
              ],
            },
          };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/review/annotations") {
          return {
            body: {
              ok: true,
              annotation: {
                id: "ann-2",
                thread_id: "thr-1",
                file_path: "src/app.ts",
                start_line: 20,
                end_line: 22,
                body: "Extract helper",
                status: "open",
              },
            },
          };
        }
        if (req.method === "PATCH" && req.pathname === "/api/v1/review/annotations/ann-2") {
          return {
            body: {
              ok: true,
              annotation: {
                id: "ann-2",
                thread_id: "thr-1",
                file_path: "src/app.ts",
                start_line: 20,
                end_line: 22,
                body: "Extract helper",
                status: "resolved",
              },
            },
          };
        }
        if (req.method === "DELETE" && req.pathname === "/api/v1/review/annotations/ann-2") {
          return { body: { ok: true } };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/review/annotations/reanchor") {
          return { body: { ok: true, reanchored: 1, orphaned: 0, annotations: [] } };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/review/annotations/send-batch") {
          return { body: { ok: true, sent_count: 2, message_id: "msg-99" } };
        }
        return undefined;
      });

      const list = yield* handlers[ORCA_PARITY_RPC_METHODS.reviewAnnotationsList]({
        thread_id: "thr-1",
        file_path: "src/app.ts",
      });
      expect(list.annotations).toHaveLength(1);
      expect(list.annotations[0]?.id).toBe("ann-1");

      const created = yield* handlers[ORCA_PARITY_RPC_METHODS.reviewAnnotationCreate]({
        thread_id: "thr-1",
        file_path: "src/app.ts",
        start_line: 20,
        end_line: 22,
        body: "Extract helper",
      });
      expect(created.ok).toBe(true);
      expect(created.annotation?.id).toBe("ann-2");

      const updated = yield* handlers[ORCA_PARITY_RPC_METHODS.reviewAnnotationUpdate]({
        id: "ann-2",
        status: "resolved",
      });
      expect(updated.annotation?.status).toBe("resolved");

      const deleted = yield* handlers[ORCA_PARITY_RPC_METHODS.reviewAnnotationDelete]({
        id: "ann-2",
      });
      expect(deleted.ok).toBe(true);

      const reanchored = yield* handlers[ORCA_PARITY_RPC_METHODS.reviewAnnotationsReanchor]({
        thread_id: "thr-1",
      });
      expect(reanchored.reanchored).toBe(1);

      // Also verify spread onto makeFalqMethods proxy
      const sendBatchFn = (
        methods as unknown as Record<string, (input: unknown) => Effect.Effect<unknown, Error>>
      )[ORCA_PARITY_RPC_METHODS.reviewAnnotationsSendBatch]!;
      const sent = (yield* sendBatchFn({
        thread_id: "thr-1",
        annotation_ids: ["ann-1", "ann-2"],
      })) as { sent_count: number; message_id: string };
      expect(sent.sent_count).toBe(2);
      expect(sent.message_id).toBe("msg-99");

      expect(requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
        "GET /api/v1/review/annotations",
        "POST /api/v1/review/annotations",
        "PATCH /api/v1/review/annotations/ann-2",
        "DELETE /api/v1/review/annotations/ann-2",
        "POST /api/v1/review/annotations/reanchor",
        "POST /api/v1/review/annotations/send-batch",
      ]);
    }),
    ),
  );

  it("wires AI vs Human Attribution (GET/POST /api/v1/review/attribution)", async () =>
    Effect.runPromise(
      Effect.gen(function* () {
      const { handlers, requests } = makeMockHarness((req) => {
        if (req.method === "GET" && req.pathname === "/api/v1/review/attribution") {
          return {
            body: {
              ranges: [
                {
                  file_path: "src/index.ts",
                  start_line: 1,
                  end_line: 25,
                  origin: "ai",
                  model: "claude-4",
                },
                {
                  file_path: "src/index.ts",
                  start_line: 26,
                  end_line: 30,
                  origin: "human",
                  author: "alice",
                },
              ],
              summary: { ai_lines: 25, human_lines: 5 },
            },
          };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/review/attribution") {
          return { body: { ok: true, recorded: 2 } };
        }
        return undefined;
      });

      const got = yield* handlers[ORCA_PARITY_RPC_METHODS.reviewAttributionGet]({
        thread_id: "thr-1",
        file_path: "src/index.ts",
      });
      expect(got.ranges).toHaveLength(2);
      expect(got.ranges[0]?.origin).toBe("ai");
      expect(got.ranges[1]?.origin).toBe("human");

      const rec = yield* handlers[ORCA_PARITY_RPC_METHODS.reviewAttributionRecord]({
        thread_id: "thr-1",
        ranges: got.ranges,
      });
      expect(rec.ok).toBe(true);
      expect(rec.recorded).toBe(2);

      expect(requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
        "GET /api/v1/review/attribution",
        "POST /api/v1/review/attribution",
      ]);
    }),
    ),
  );

  it(
    "wires Worktree Checkpoints, Cleanup, Preserved Branches, Multi-Repo, Ports & falq.yaml",
    async () =>
      Effect.runPromise(
        Effect.gen(function* () {
        const { handlers, requests } = makeMockHarness((req) => {
          if (req.method === "GET" && req.pathname === "/api/v1/worktrees/checkpoints") {
            return {
              body: {
                checkpoints: [
                  {
                    id: "cp-1",
                    worktree_path: "/repo/wt-1",
                    status: "in-review",
                    summary: "Ready for QA",
                  },
                ],
              },
            };
          }
          if (req.method === "POST" && req.pathname === "/api/v1/worktrees/checkpoints") {
            return {
              body: {
                ok: true,
                checkpoint: {
                  id: "cp-1",
                  worktree_path: "/repo/wt-1",
                  status: "completed",
                  summary: "Merged",
                },
              },
            };
          }
          if (req.method === "POST" && req.pathname === "/api/v1/worktrees/cleanup/preview") {
            return { body: { candidates: ["/repo/wt-old"], reclaimable_bytes: 1024 } };
          }
          if (req.method === "POST" && req.pathname === "/api/v1/worktrees/cleanup/run") {
            return { body: { ok: true, removed: 1, preserved_branches: ["feat/wip"] } };
          }
          if (req.method === "GET" && req.pathname === "/api/v1/worktrees/preserved-branches") {
            return {
              body: {
                branches: [{ id: "pb-1", branch: "feat/wip", unmerged_commits: 3 }],
              },
            };
          }
          if (
            req.method === "POST" &&
            req.pathname === "/api/v1/worktrees/preserved-branches/resolve"
          ) {
            return { body: { ok: true, action: "keep" } };
          }
          if (req.method === "POST" && req.pathname === "/api/v1/projects/multi-repo/scan") {
            return { body: { repos: [{ path: "/ws/api" }, { path: "/ws/web" }] } };
          }
          if (req.method === "POST" && req.pathname === "/api/v1/projects/multi-repo/task-folder") {
            return { body: { ok: true, folder: "/ws/tasks/feat-x" } };
          }
          if (req.method === "GET" && req.pathname === "/api/v1/worktrees/ports") {
            return {
              body: {
                ports: [{ port: 3000, protocol: "http", process: "vite", url: "http://localhost:3000" }],
              },
            };
          }
          if (req.method === "GET" && req.pathname === "/api/v1/worktrees/config") {
            return { body: { found: true, path: "falq.yaml", setup_script: "bun install" } };
          }
          return undefined;
        });

        const cps = yield* handlers[ORCA_PARITY_RPC_METHODS.worktreeCheckpointsList]({
          project_id: "proj-1",
        });
        expect(cps.checkpoints[0]?.status).toBe("in-review");

        const upserted = yield* handlers[ORCA_PARITY_RPC_METHODS.worktreeCheckpointUpsert]({
          worktree_path: "/repo/wt-1",
          status: "completed",
          summary: "Merged",
        });
        expect(upserted.checkpoint?.status).toBe("completed");

        const preview = yield* handlers[ORCA_PARITY_RPC_METHODS.worktreeCleanupPreview]({
          stale_days: 7,
        });
        expect(preview.reclaimable_bytes).toBe(1024);

        const ran = yield* handlers[ORCA_PARITY_RPC_METHODS.worktreeCleanupRun]({
          preserve_unmerged: true,
        });
        expect(ran.removed).toBe(1);

        const preserved = yield* handlers[ORCA_PARITY_RPC_METHODS.worktreePreservedBranchesList]({
          project_id: "proj-1",
        });
        expect(preserved.branches).toHaveLength(1);

        const resolved = yield* handlers[ORCA_PARITY_RPC_METHODS.worktreePreservedBranchResolve]({
          branch: "feat/wip",
          action: "keep",
        });
        expect(resolved.ok).toBe(true);

        const scan = yield* handlers[ORCA_PARITY_RPC_METHODS.multiRepoScan]({ root_path: "/ws" });
        expect(Array.isArray(scan.repos)).toBe(true);

        const taskFolder = yield* handlers[ORCA_PARITY_RPC_METHODS.multiRepoCreateTaskFolder]({
          name: "feat-x",
          repos: [{ path: "/ws/api" }],
        });
        expect(taskFolder.ok).toBe(true);

        const ports = yield* handlers[ORCA_PARITY_RPC_METHODS.worktreePortsList]({
          cwd: "/repo/wt-1",
        });
        expect(ports.ports[0]?.port).toBe(3000);

        const config = yield* handlers[ORCA_PARITY_RPC_METHODS.worktreeConfigGet]({
          cwd: "/repo/wt-1",
        });
        expect(config.path).toBe("falq.yaml");

        expect(requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
          "GET /api/v1/worktrees/checkpoints",
          "POST /api/v1/worktrees/checkpoints",
          "POST /api/v1/worktrees/cleanup/preview",
          "POST /api/v1/worktrees/cleanup/run",
          "GET /api/v1/worktrees/preserved-branches",
          "POST /api/v1/worktrees/preserved-branches/resolve",
          "POST /api/v1/projects/multi-repo/scan",
          "POST /api/v1/projects/multi-repo/task-folder",
          "GET /api/v1/worktrees/ports",
          "GET /api/v1/worktrees/config",
        ]);
      }),
      ),
  );

  it("wires Plugin & Theme System 2.0 endpoints", async () =>
    Effect.runPromise(
      Effect.gen(function* () {
      const sampleDoc = {
        version: 1,
        id: "ext-status",
        title: "Status Panel",
        body: {
          type: "stack",
          children: [
            { type: "text", text: "Healthy", style: { fg: "$success" } },
            { type: "button", label: "Refresh", action: "refresh" },
          ],
        },
      };

      const { handlers, requests } = makeMockHarness((req) => {
        if (req.method === "GET" && req.pathname === "/api/v1/plugins/catalogs") {
          return {
            body: {
              catalogs: [
                {
                  id: "cat-1",
                  name: "Official",
                  url: "https://example.com/falq-catalog.json",
                  ref: "main",
                  commit_sha: "abc1234",
                  entries: [{ id: "linear-mode", name: "Linear Mode", kind: "mode" }],
                },
              ],
            },
          };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/plugins/catalogs") {
          return { body: { ok: true, id: "cat-2" } };
        }
        if (req.method === "DELETE" && req.pathname === "/api/v1/plugins/catalogs/cat-2") {
          return { body: { ok: true } };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/plugins/catalogs/refresh") {
          return { body: { ok: true, refreshed: 1 } };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/plugins/catalogs/install") {
          return { body: { ok: true, installed: "linear-mode" } };
        }
        if (req.method === "GET" && req.pathname === "/api/v1/extensions/ext-1/panel") {
          return { body: { document: sampleDoc } };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/extensions/ext-1/panel/action") {
          return { body: { ok: true, document: sampleDoc } };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/extensions/ext-1/panel/check") {
          return { body: { ok: true, diagnostics: [] } };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/theme/derive") {
          return { body: { ok: true, aa_passed: true, tokens: { surface: "#18181b" } } };
        }
        return undefined;
      });

      const catalogs = yield* handlers[ORCA_PARITY_RPC_METHODS.pluginCatalogsList]();
      expect(catalogs.catalogs[0]?.commit_sha).toBe("abc1234");

      const added = yield* handlers[ORCA_PARITY_RPC_METHODS.pluginCatalogAdd]({
        url: "https://example.com/custom.json",
        ref: "main",
      });
      expect(added.ok).toBe(true);

      const removed = yield* handlers[ORCA_PARITY_RPC_METHODS.pluginCatalogRemove]({ id: "cat-2" });
      expect(removed.ok).toBe(true);

      const refreshed = yield* handlers[ORCA_PARITY_RPC_METHODS.pluginCatalogsRefresh]({
        id: "cat-1",
      });
      expect(refreshed.refreshed).toBe(1);

      const installed = yield* handlers[ORCA_PARITY_RPC_METHODS.pluginCatalogInstall]({
        catalog_id: "cat-1",
        entry_id: "linear-mode",
        kind: "mode",
      });
      expect(installed.installed).toBe("linear-mode");

      const panel = yield* handlers[ORCA_PARITY_RPC_METHODS.extensionPanelGet]({
        id: "ext-1",
        slot: "sidebar",
      });
      expect(panel.document.id).toBe("ext-status");

      const actionRes = yield* handlers[ORCA_PARITY_RPC_METHODS.extensionPanelAction]({
        id: "ext-1",
        action: "refresh",
      });
      expect(actionRes.ok).toBe(true);

      const checkRes = yield* handlers[ORCA_PARITY_RPC_METHODS.extensionPanelCheck]({
        id: "ext-1",
        document: sampleDoc,
      });
      expect(checkRes.local.ok).toBe(true);
      expect(checkRes.local.interactiveCount).toBe(1);

      const derived = yield* handlers[ORCA_PARITY_RPC_METHODS.themeDerive]({
        surface: "#18181b",
        accent: "#3b82f6",
        mode: "dark",
        apply: true,
      });
      expect(derived.aa_passed).toBe(true);

      expect(requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
        "GET /api/v1/plugins/catalogs",
        "POST /api/v1/plugins/catalogs",
        "DELETE /api/v1/plugins/catalogs/cat-2",
        "POST /api/v1/plugins/catalogs/refresh",
        "POST /api/v1/plugins/catalogs/install",
        "GET /api/v1/extensions/ext-1/panel",
        "POST /api/v1/extensions/ext-1/panel/action",
        "POST /api/v1/extensions/ext-1/panel/check",
        "POST /api/v1/theme/derive",
      ]);
    }),
    ),
  );

  it("wires Reliability & Search endpoints (Hibernation, Hangs, Sessions, Host Boundary)", async () =>
    Effect.runPromise(
      Effect.gen(function* () {
      const { handlers, requests } = makeMockHarness((req) => {
        if (req.method === "GET" && req.pathname === "/api/v1/hibernation/policy") {
          return { body: { enabled: true, idle_minutes: 30 } };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/hibernation/policy") {
          return { body: { ok: true, enabled: true, idle_minutes: 45 } };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/hibernation/sweep") {
          return { body: { ok: true, hibernated: 2 } };
        }
        if (req.method === "GET" && req.pathname === "/api/v1/diagnostics/hangs") {
          return { body: { hangs: [{ id: "h-1", duration_ms: 4200 }] } };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/diagnostics/hangs/record") {
          return { body: { ok: true, id: "h-2" } };
        }
        if (req.method === "GET" && req.pathname === "/api/v1/search/sessions") {
          return {
            body: {
              total: 1,
              hits: [
                {
                  thread_id: "thr-1",
                  title: "Fix diff viewer",
                  first_prompt: "Please add onion-skin mode to the image diff viewer",
                  harness: "claude",
                  branch: "feat/diff",
                },
              ],
            },
          };
        }
        if (req.method === "GET" && req.pathname === "/api/v1/hosts/boundary") {
          return { body: { host_id: "local", state: "local", capabilities: { exec: true } } };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/hosts/boundary/check") {
          return { body: { allowed: true, state: "trusted_remote" } };
        }
        return undefined;
      });

      const policy = yield* handlers[ORCA_PARITY_RPC_METHODS.hibernationPolicyGet]();
      expect(policy.idle_minutes).toBe(30);

      const updatedPolicy = yield* handlers[ORCA_PARITY_RPC_METHODS.hibernationPolicySet]({
        enabled: true,
        idle_minutes: 45,
      });
      expect(updatedPolicy.idle_minutes).toBe(45);

      const sweep = yield* handlers[ORCA_PARITY_RPC_METHODS.hibernationSweep]({ dry_run: false });
      expect(sweep.hibernated).toBe(2);

      const hangs = yield* handlers[ORCA_PARITY_RPC_METHODS.diagnosticsHangsList]({ limit: 10 });
      expect(Array.isArray(hangs.hangs)).toBe(true);

      const hangReport = yield* handlers[ORCA_PARITY_RPC_METHODS.diagnosticsHangReport]({
        thread_id: "thr-1",
        duration_ms: 3500,
        surface: "web",
      });
      expect(hangReport.ok).toBe(true);

      const search = yield* handlers[ORCA_PARITY_RPC_METHODS.searchSessions]({
        q: "onion-skin",
        harness: "claude",
      });
      expect(search.total).toBe(1);
      expect(search.hits[0]?.thread_id).toBe("thr-1");

      const boundary = yield* handlers[ORCA_PARITY_RPC_METHODS.hostBoundaryGet]({
        host_id: "local",
      });
      expect(boundary.state).toBe("local");

      const boundaryCheck = yield* handlers[ORCA_PARITY_RPC_METHODS.hostBoundaryCheck]({
        host_id: "vps-1",
        action: "exec",
      });
      expect(boundaryCheck.allowed).toBe(true);

      expect(requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
        "GET /api/v1/hibernation/policy",
        "POST /api/v1/hibernation/policy",
        "POST /api/v1/hibernation/sweep",
        "GET /api/v1/diagnostics/hangs",
        "POST /api/v1/diagnostics/hangs/record",
        "GET /api/v1/search/sessions",
        "GET /api/v1/hosts/boundary",
        "POST /api/v1/hosts/boundary/check",
      ]);
    }),
    ),
  );

  it("validates declarative panels with validateDeclarativePanel and resolves semantic tokens", () => {
    const validReport = validateDeclarativePanel({
      version: 1,
      title: "Metrics",
      body: {
        type: "form",
        submitAction: "save",
        fields: [
          { type: "input", name: "endpoint", placeholder: "https://..." },
          { type: "toggle", name: "enabled", checked: true },
        ],
        children: [
          { type: "stat", label: "Latency", value: "12ms", style: { bg: "$surface", fg: "$accent" } },
          { type: "button", label: "Apply", action: "apply" },
        ],
      },
    });
    expect(validReport.ok).toBe(true);
    expect(validReport.mobileReady).toBe(true);
    expect(validReport.webReady).toBe(true);
    expect(validReport.interactiveCount).toBe(4);

    const invalidReport = validateDeclarativePanel({
      body: {
        type: "stack",
        children: [
          { type: "button", label: "" }, // missing label + action
          { type: "text", text: "Bad token", style: { fg: "$nonexistent" } },
          { type: "card", style: { width: 520 }, children: [] }, // mobile overflow warning
        ],
      },
    });
    expect(invalidReport.ok).toBe(false);
    expect(invalidReport.mobileReady).toBe(false);
    const codes = invalidReport.diagnostics.map((d) => d.code);
    expect(codes).toContain("missing_label");
    expect(codes).toContain("missing_action");
    expect(codes).toContain("unknown_theme_token");
    expect(codes).toContain("mobile_overflow_risk");

    const preview = deriveWcagThemePreview("#18181b", "#3b82f6", "dark");
    expect(resolveSemanticToken("$accent", preview.palette)).toBe(preview.palette.accent);
    expect(resolveSemanticToken("$surface", preview.palette)).toBe(preview.palette.surface);
    expect(resolveSemanticToken("#ff00aa", preview.palette)).toBe("#ff00aa");
  });

  it("derives WCAG 4.5:1 AA compliant palettes for both dark and light seeds", () => {
    const dark = deriveWcagThemePreview("#0f172a", "#38bdf8", "dark");
    expect(dark.contrast.aaPassed).toBe(true);
    expect(dark.contrast.textOnSurface).toBeGreaterThanOrEqual(7.0);
    expect(dark.contrast.mutedOnSurface).toBeGreaterThanOrEqual(4.5);
    expect(dark.contrast.accentOnSurface).toBeGreaterThanOrEqual(4.5);
    expect(dark.contrast.accentFgOnAccent).toBeGreaterThanOrEqual(4.5);

    const light = deriveWcagThemePreview("#f1f5f9", "#1d4ed8", "light");
    expect(light.contrast.aaPassed).toBe(true);
    expect(light.contrast.textOnSurface).toBeGreaterThanOrEqual(7.0);
    expect(light.contrast.mutedOnSurface).toBeGreaterThanOrEqual(4.5);
    expect(light.contrast.accentOnSurface).toBeGreaterThanOrEqual(4.5);
    expect(light.contrast.accentFgOnAccent).toBeGreaterThanOrEqual(4.5);
  });
});
