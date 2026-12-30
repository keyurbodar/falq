/**
 * Orca Parity RPC Handlers & Domain Types (Review Annotations, Attribution,
 * Worktree Checkpoints/Cleanup/Ports, Plugin Catalogs/Panels, Theme Derivation,
 * Hibernation, Hang Diagnostics, Cross-Host Search, Host Boundary).
 */
import * as Effect from "effect/Effect";

import {
  type DeclarativePanelDocument,
  type PanelValidationReport,
  validateDeclarativePanel,
} from "../plugins/declarativeUi.ts";
import type { FalqClient } from "./client.ts";
import { asArray, asBoolean, asNumber, asRecord, asString, cleanQuery } from "./coerce.ts";

export const ORCA_PARITY_RPC_METHODS = {
  reviewAnnotationsList: "review.annotations.list",
  reviewAnnotationCreate: "review.annotations.create",
  reviewAnnotationUpdate: "review.annotations.update",
  reviewAnnotationDelete: "review.annotations.delete",
  reviewAnnotationsReanchor: "review.annotations.reanchor",
  reviewAnnotationsSendBatch: "review.annotations.sendBatch",
  reviewAttributionGet: "review.attribution.get",
  reviewAttributionRecord: "review.attribution.record",
  worktreeCheckpointsList: "worktrees.checkpoints.list",
  worktreeCheckpointUpsert: "worktrees.checkpoints.upsert",
  worktreeCleanupPreview: "worktrees.cleanup.preview",
  worktreeCleanupRun: "worktrees.cleanup.run",
  worktreePreservedBranchesList: "worktrees.preservedBranches.list",
  worktreePreservedBranchResolve: "worktrees.preservedBranches.resolve",
  multiRepoScan: "projects.multiRepo.scan",
  multiRepoCreateTaskFolder: "projects.multiRepo.createTaskFolder",
  worktreePortsList: "worktrees.ports.list",
  worktreeConfigGet: "worktrees.config.get",
  pluginCatalogsList: "plugins.catalogs.list",
  pluginCatalogAdd: "plugins.catalogs.add",
  pluginCatalogRemove: "plugins.catalogs.remove",
  pluginCatalogsRefresh: "plugins.catalogs.refresh",
  pluginCatalogInstall: "plugins.catalogs.install",
  extensionPanelGet: "extensions.panel.get",
  extensionPanelAction: "extensions.panel.action",
  extensionPanelCheck: "extensions.panel.check",
  themeDerive: "theme.derive",
  hibernationPolicyGet: "hibernation.policy.get",
  hibernationPolicySet: "hibernation.policy.set",
  hibernationSweep: "hibernation.sweep",
  diagnosticsHangsList: "diagnostics.hangs.list",
  diagnosticsHangReport: "diagnostics.hangs.report",
  searchSessions: "search.sessions",
  hostBoundaryGet: "hosts.boundary.get",
  hostBoundaryCheck: "hosts.boundary.check",
} as const;

export type ReviewAnnotationStatus = "open" | "resolved" | "sent";
export interface ReviewAnnotation {
  readonly id: string;
  readonly thread_id: string;
  readonly file_path: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly side?: "old" | "new";
  readonly body: string;
  readonly author?: string;
  readonly status: ReviewAnnotationStatus;
  readonly replies?: ReadonlyArray<{ readonly id: string; readonly author: string; readonly body: string; readonly created_at: string }>;
  readonly anchor_snippet?: string;
  readonly created_at?: string;
  readonly updated_at?: string;
}
export interface ReviewAnnotationCreateInput {
  readonly thread_id: string;
  readonly file_path: string;
  readonly start_line: number;
  readonly end_line?: number;
  readonly side?: "old" | "new";
  readonly body: string;
  readonly author?: string;
  readonly anchor_snippet?: string;
}
export interface ReviewAnnotationUpdateInput {
  readonly id: string;
  readonly body?: string;
  readonly status?: ReviewAnnotationStatus;
  readonly start_line?: number;
  readonly end_line?: number;
  readonly reply?: { readonly author?: string; readonly body: string };
}
export type AttributionOrigin = "ai" | "human" | "mixed";
export interface AttributionLineRange {
  readonly file_path: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly origin: AttributionOrigin;
  readonly model?: string;
  readonly author?: string;
  readonly turn_id?: string;
}
export type WorktreeCheckpointStatus = "todo" | "in-progress" | "in-review" | "completed";
export interface WorktreeCheckpoint {
  readonly id: string;
  readonly project_id?: string;
  readonly worktree_path: string;
  readonly branch?: string;
  readonly status: WorktreeCheckpointStatus;
  readonly summary: string;
  readonly updated_at?: string;
}
export interface PreservedBranchEntry {
  readonly id: string;
  readonly branch: string;
  readonly commit_sha?: string;
  readonly worktree_path?: string;
  readonly project_id?: string;
  readonly reason?: string;
  readonly preserved_at?: string;
  readonly unmerged_commits?: number;
}
export interface WorktreePortEntry {
  readonly port: number;
  readonly host?: string;
  readonly protocol?: "http" | "https" | "tcp";
  readonly pid?: number;
  readonly process?: string;
  readonly url?: string;
  readonly cwd?: string;
  readonly label?: string;
}
export interface PluginCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly kind: "plugin" | "mode" | "theme";
  readonly version?: string;
  readonly commit_sha?: string;
  readonly installed?: boolean;
  readonly update_available?: boolean;
  readonly author?: string;
  readonly tags?: ReadonlyArray<string>;
}
export interface PluginCatalogSource {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly ref: string;
  readonly commit_sha?: string;
  readonly updated_at?: string;
  readonly entries: ReadonlyArray<PluginCatalogEntry>;
}
export interface ThemeDeriveInput {
  readonly name?: string;
  readonly surface: string;
  readonly accent: string;
  readonly surface_alt?: string;
  readonly mode?: "dark" | "light";
  readonly font_family?: string;
  readonly mono_font_family?: string;
  readonly radius?: number | string;
  readonly density?: "compact" | "comfortable" | "spacious";
  readonly overrides?: Readonly<Record<string, string>>;
  readonly ansi_overrides?: Readonly<Record<string, string>>;
  readonly apply?: boolean;
}
export interface HibernationPolicy {
  readonly enabled: boolean;
  readonly idle_minutes: number;
  readonly max_active_worktrees?: number;
  readonly preserve_dirty?: boolean;
}
export interface SessionSearchHit {
  readonly thread_id: string;
  readonly title: string;
  readonly first_prompt: string;
  readonly snippet?: string;
  readonly harness?: string;
  readonly project_id?: string;
  readonly project_name?: string;
  readonly branch?: string;
  readonly host_id?: string;
  readonly host_label?: string;
  readonly updated_at?: string;
}
export type HostBoundaryState = "local" | "trusted_remote" | "untrusted_remote";
export interface HostBoundarySnapshot {
  readonly host_id: string;
  readonly state: HostBoundaryState;
  readonly allowed_roots?: ReadonlyArray<string>;
  readonly capabilities?: Readonly<Record<string, boolean>>;
}

const optStr = <K extends string>(r: Record<string, unknown>, k: K) =>
  typeof r[k] === "string" ? ({ [k]: r[k] } as Record<K, string>) : {};

const msOrStr = (r: Record<string, unknown>, strKey: string, msKey: string): string | undefined => {
  if (typeof r[strKey] === "string" && (r[strKey] as string).trim()) return r[strKey] as string;
  if (typeof r[msKey] === "number" && Number.isFinite(r[msKey]) && (r[msKey] as number) > 0) {
    return new Date(r[msKey] as number).toISOString();
  }
  return undefined;
};

function parseReviewAnnotation(raw: unknown): ReviewAnnotation | null {
  const r = asRecord(raw);
  const id = asString(r.id).trim();
  if (!id) return null;
  const s = asString(r.status, "open");
  const status: ReviewAnnotationStatus = s === "resolved" || s === "sent" ? s : "open";
  const sideRaw = asString(r.side);
  const replies = asArray(r.replies).flatMap((entry) => {
    const er = asRecord(entry);
    const body = asString(er.body);
    return body
      ? [{ id: asString(er.id, `reply-${Math.random().toString(36).slice(2, 8)}`), author: asString(er.author, "user"), body, created_at: msOrStr(er, "created_at", "created_at_ms") ?? "" }]
      : [];
  });
  const start = Math.max(1, Math.floor(asNumber(r.start_line, 1)));
  const snippet = asString(r.anchor_snippet || r.line_snippet).trim();
  const created_at = msOrStr(r, "created_at", "created_at_ms");
  const updated_at = msOrStr(r, "updated_at", "updated_at_ms");
  return {
    id,
    thread_id: asString(r.thread_id),
    file_path: asString(r.file_path),
    start_line: start,
    end_line: Math.max(1, Math.floor(asNumber(r.end_line, start))),
    ...(sideRaw === "old" || sideRaw === "new" ? { side: sideRaw } : {}),
    body: asString(r.body),
    ...optStr(r, "author"),
    status,
    ...(replies.length > 0 ? { replies } : {}),
    ...(snippet ? { anchor_snippet: snippet } : {}),
    ...(created_at ? { created_at } : {}),
    ...(updated_at ? { updated_at } : {}),
  };
}

function parseAttributionRange(raw: unknown, fallbackFilePath = ""): AttributionLineRange | null {
  const r = asRecord(raw);
  const file_path = asString(r.file_path || fallbackFilePath).trim();
  if (!file_path) return null;
  const o = asString(r.origin || r.source, "human");
  const origin: AttributionOrigin = o === "ai" || o === "mixed" ? o : "human";
  const start_line = Math.max(1, Math.floor(asNumber(r.start_line, 1)));
  return {
    file_path,
    start_line,
    end_line: Math.max(start_line, Math.floor(asNumber(r.end_line, start_line))),
    origin,
    ...optStr(r, "model"),
    ...optStr(r, "author"),
    ...optStr(r, "turn_id"),
  };
}

function parseWorktreeCheckpoint(raw: unknown): WorktreeCheckpoint | null {
  const r = asRecord(raw);
  const worktree_path = asString(r.worktree_path).trim();
  if (!worktree_path) return null;
  const s = asString(r.status, "todo");
  const status: WorktreeCheckpointStatus =
    s === "in-progress" || s === "in-review" || s === "completed" ? s : "todo";
  const updated_at = msOrStr(r, "updated_at", "updated_at_ms");
  return {
    id: asString(r.id, worktree_path),
    ...optStr(r, "project_id"),
    worktree_path,
    ...optStr(r, "branch"),
    status,
    summary: asString(r.summary || r.comment),
    ...(updated_at ? { updated_at } : {}),
  };
}

const mapList = <T>(raw: unknown, fn: (x: unknown) => T | null): ReadonlyArray<T> =>
  asArray(raw).map(fn).filter((x): x is T => x !== null);

const M = ORCA_PARITY_RPC_METHODS;

export function orcaParityHandlers({ client }: { readonly client: FalqClient }) {
  return {
    [M.reviewAnnotationsList]: (i?: { readonly thread_id?: string; readonly file_path?: string; readonly status?: string }) =>
      client.reviewAnnotationsList(cleanQuery({ thread_id: i?.thread_id, file_path: i?.file_path, status: i?.status })).pipe(
        Effect.map((raw) => ({ annotations: mapList(raw.annotations, parseReviewAnnotation) })),
      ),
    [M.reviewAnnotationCreate]: (i: ReviewAnnotationCreateInput) =>
      client.reviewAnnotationCreate({ ...i, ...(i.anchor_snippet !== undefined ? { line_snippet: i.anchor_snippet } : {}) }).pipe(
        Effect.map((raw) => ({ ok: asBoolean(raw.ok, true), annotation: parseReviewAnnotation(raw.annotation ?? raw) })),
      ),
    [M.reviewAnnotationUpdate]: ({ id, ...patch }: ReviewAnnotationUpdateInput) =>
      client.reviewAnnotationUpdate(id, { ...patch }).pipe(Effect.map((raw) => ({ ok: asBoolean(raw.ok, true), annotation: parseReviewAnnotation(raw.annotation ?? raw) }))),
    [M.reviewAnnotationDelete]: (i: { readonly id: string }) =>
      client.reviewAnnotationDelete(i.id).pipe(Effect.map((raw) => ({ ok: asBoolean(raw.ok, true), id: i.id }))),
    [M.reviewAnnotationsReanchor]: (i: { readonly thread_id: string; readonly file_path?: string; readonly diff_patch?: string }) =>
      client.reviewAnnotationsReanchor({ ...i }).pipe(
        Effect.map((raw) => ({ ok: asBoolean(raw.ok, true), reanchored: asNumber(raw.updated_count ?? raw.reanchored, 0), orphaned: asNumber(raw.orphaned, 0), annotations: mapList(raw.annotations, parseReviewAnnotation) })),
      ),
    [M.reviewAnnotationsSendBatch]: (i: { readonly thread_id: string; readonly annotation_ids?: ReadonlyArray<string>; readonly prompt_prefix?: string; readonly dispatch?: boolean; readonly resolve_after?: boolean }) =>
      client.reviewAnnotationsSendBatch({ ...i, dispatch: i.dispatch ?? true, resolve_after: i.resolve_after ?? true }).pipe(
        Effect.map((raw) => ({
          ok: asBoolean(raw.ok, true),
          sent_count: asNumber(raw.count ?? raw.sent_count, 0),
          message_id: typeof raw.turn_id === "string" ? raw.turn_id : typeof raw.message_id === "string" ? raw.message_id : undefined,
        })),
      ),
    [M.reviewAttributionGet]: (i?: { readonly thread_id?: string; readonly file_path?: string; readonly cwd?: string }) =>
      client.reviewAttributionGet(cleanQuery({ thread_id: i?.thread_id, file_path: i?.file_path, cwd: i?.cwd })).pipe(
        Effect.map((raw) => {
          const outerPath = asString(raw.file_path || i?.file_path || "");
          return {
            ranges: asArray(raw.ranges ?? raw.attributions)
              .map((entry) => parseAttributionRange(entry, outerPath))
              .filter((x): x is AttributionLineRange => x !== null),
            summary: asRecord(raw.summary),
          };
        }),
      ),
    [M.reviewAttributionRecord]: (i: { readonly thread_id?: string; readonly ranges: ReadonlyArray<AttributionLineRange> }) => {
      const first = i.ranges[0];
      return client
        .reviewAttributionRecord({
          ...i,
          ...(first ? { file_path: first.file_path, start_line: first.start_line, end_line: first.end_line, origin: first.origin, model: first.model, author: first.author, turn_id: first.turn_id } : {}),
        })
        .pipe(Effect.map((raw) => ({ ok: asBoolean(raw.ok, true), recorded: asNumber(raw.recorded, i.ranges.length) })));
    },
    [M.worktreeCheckpointsList]: (i?: { readonly project_id?: string; readonly worktree_path?: string; readonly status?: string }) =>
      client.worktreeCheckpointsList(cleanQuery({ project_id: i?.project_id, worktree_path: i?.worktree_path, status: i?.status })).pipe(
        Effect.map((raw) => ({ checkpoints: mapList(raw.checkpoints, parseWorktreeCheckpoint) })),
      ),
    [M.worktreeCheckpointUpsert]: (i: { readonly project_id?: string; readonly worktree_path: string; readonly branch?: string; readonly status: WorktreeCheckpointStatus; readonly summary: string }) =>
      client.worktreeCheckpointUpsert({ ...i, comment: i.summary }).pipe(
        Effect.map((raw) => ({ ok: asBoolean(raw.ok, true), checkpoint: parseWorktreeCheckpoint(raw.checkpoint ?? raw) })),
      ),
    [M.worktreeCleanupPreview]: (i?: { readonly project_id?: string; readonly cwd?: string; readonly stale_days?: number }) =>
      client.worktreeCleanupPreview(i ? { ...i, ...(i.cwd ? { repo_path: i.cwd } : {}) } : undefined),
    [M.worktreeCleanupRun]: (i?: { readonly project_id?: string; readonly cwd?: string; readonly paths?: ReadonlyArray<string>; readonly preserve_unmerged?: boolean }) =>
      client.worktreeCleanupRun(i ? { ...i, ...(i.cwd ? { repo_path: i.cwd } : {}) } : undefined),
    [M.worktreePreservedBranchesList]: (i?: { readonly project_id?: string; readonly cwd?: string }) =>
      client.worktreePreservedBranchesList(cleanQuery({ project_id: i?.project_id, cwd: i?.cwd, repo_path: i?.cwd })).pipe(
        Effect.map((raw) => ({
          branches: asArray(raw.branches).map((b) => {
            const br = asRecord(b);
            return {
              ...br,
              id: asString(br.id || br.branch),
              branch: asString(br.branch),
              commit_sha: asString(br.commit_sha || br.head_sha) || undefined,
              worktree_path: asString(br.worktree_path || br.repo_path) || undefined,
            } as PreservedBranchEntry;
          }),
        })),
      ),
    [M.worktreePreservedBranchResolve]: (i: { readonly id?: string; readonly branch: string; readonly cwd?: string; readonly action: "keep" | "delete" | "force_delete" | "restore" }) =>
      client.worktreePreservedBranchResolve({ ...i, ...(i.cwd ? { repo_path: i.cwd } : {}) }),
    [M.multiRepoScan]: (i: { readonly root_path: string; readonly max_depth?: number }) => client.multiRepoScan({ ...i }),
    [M.multiRepoCreateTaskFolder]: (i: { readonly name: string; readonly root_path?: string; readonly repos: ReadonlyArray<{ readonly path: string; readonly branch?: string; readonly base_ref?: string }> }) =>
      client.multiRepoCreateTaskFolder({ ...i }),
    [M.worktreePortsList]: (i?: { readonly cwd?: string; readonly worktree_path?: string; readonly project_id?: string }) =>
      client.worktreePortsList(cleanQuery({ cwd: i?.cwd, worktree_path: i?.worktree_path, project_id: i?.project_id })).pipe(
        Effect.map((raw) => ({
          ports: asArray(raw.ports).map((p) => {
            const pr = asRecord(p);
            return {
              ...pr,
              port: asNumber(pr.port, 0),
              process: asString(pr.process || pr.command) || undefined,
              cwd: asString(pr.cwd || pr.worktree_path) || undefined,
            } as WorktreePortEntry;
          }),
        })),
      ),
    [M.worktreeConfigGet]: (i?: { readonly cwd?: string; readonly project_id?: string }) =>
      client.worktreeConfigGet(cleanQuery({ cwd: i?.cwd, project_id: i?.project_id })),
    [M.pluginCatalogsList]: () =>
      client.pluginCatalogsList().pipe(Effect.map((raw) => ({ catalogs: asArray(raw.catalogs) as ReadonlyArray<PluginCatalogSource> }))),
    [M.pluginCatalogAdd]: (i: { readonly url: string; readonly ref?: string; readonly name?: string }) =>
      client.pluginCatalogAdd({ ...i, git_url: i.url }),
    [M.pluginCatalogRemove]: (i: { readonly id: string }) => client.pluginCatalogRemove(i.id),
    [M.pluginCatalogsRefresh]: (i?: { readonly id?: string }) => client.pluginCatalogsRefresh(i ? { ...i } : undefined),
    [M.pluginCatalogInstall]: (i: { readonly catalog_id?: string; readonly entry_id: string; readonly ref?: string; readonly kind?: "plugin" | "mode" | "theme" }) =>
      client.pluginCatalogInstall({ ...i, plugin_id: i.entry_id }),
    [M.extensionPanelGet]: (i: { readonly id: string; readonly slot?: string; readonly thread_id?: string; readonly cwd?: string }) =>
      client.extensionPanelGet(i.id, cleanQuery({ slot: i.slot, thread_id: i.thread_id, cwd: i.cwd })).pipe(
        Effect.map((raw) => ({ document: (raw.document ?? raw.panel ?? raw) as DeclarativePanelDocument, raw })),
      ),
    [M.extensionPanelAction]: (i: { readonly id: string; readonly action: string; readonly payload?: Readonly<Record<string, unknown>>; readonly form_values?: Readonly<Record<string, unknown>> }) =>
      client.extensionPanelAction(i.id, { action: i.action, ...(i.payload !== undefined ? { payload: i.payload } : {}), ...(i.form_values !== undefined ? { form_values: i.form_values } : {}) }),
    [M.extensionPanelCheck]: (i: { readonly id: string; readonly document: unknown }) =>
      client
        .extensionPanelCheck(i.id, {
          document: i.document,
          raw_json: typeof i.document === "string" ? i.document : JSON.stringify(i.document ?? {}),
        })
        .pipe(Effect.map((raw) => ({ server: raw, local: validateDeclarativePanel(i.document) as PanelValidationReport }))),
    [M.themeDerive]: (i: ThemeDeriveInput) => client.themeDerive({ ...i }),
    [M.hibernationPolicyGet]: () => client.hibernationPolicyGet(),
    [M.hibernationPolicySet]: (i: HibernationPolicy) => client.hibernationPolicySet({ ...i }),
    [M.hibernationSweep]: (i?: { readonly dry_run?: boolean; readonly force?: boolean }) => client.hibernationSweep(i ? { ...i } : undefined),
    [M.diagnosticsHangsList]: (i?: { readonly limit?: number; readonly thread_id?: string }) =>
      client.diagnosticsHangsList(cleanQuery({ limit: i?.limit, thread_id: i?.thread_id })),
    [M.diagnosticsHangReport]: (i: { readonly thread_id?: string; readonly duration_ms: number; readonly surface?: string; readonly stack?: string; readonly detail?: string }) =>
      client.diagnosticsHangReport({ ...i }),
    [M.searchSessions]: (i: { readonly q: string; readonly harness?: string; readonly project_id?: string; readonly branch?: string; readonly host_id?: string; readonly limit?: number }) =>
      client.searchSessions(cleanQuery({ q: i.q, harness: i.harness, project_id: i.project_id, branch: i.branch, host_id: i.host_id, limit: i.limit })).pipe(
        Effect.map((raw) => {
          const hits = asArray(raw.matches ?? raw.hits ?? raw.sessions ?? raw.results).map((entry) => {
            const r = asRecord(entry);
            const hostId = asString(r.host_id || r.machine_id || r.environment_id);
            const updatedAt = msOrStr(r, "updated_at", "updated_at_ms");
            return {
              ...r,
              thread_id: asString(r.thread_id || r.id),
              title: asString(r.title || r.thread_id),
              first_prompt: asString(r.first_prompt || r.snippet),
              ...(hostId ? { host_id: hostId } : {}),
              ...(updatedAt ? { updated_at: updatedAt } : {}),
            } as SessionSearchHit;
          });
          return { hits, total: asNumber(raw.total, hits.length) };
        }),
      ),
    [M.hostBoundaryGet]: (i?: { readonly host_id?: string }) => client.hostBoundaryGet(cleanQuery({ host_id: i?.host_id })),
    [M.hostBoundaryCheck]: (i: { readonly host_id?: string; readonly path?: string; readonly action?: string }) => client.hostBoundaryCheck({ ...i }),
  };
}

export type OrcaParityHandlers = ReturnType<typeof orcaParityHandlers>;
