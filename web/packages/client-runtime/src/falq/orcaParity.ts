/**
 * Wave A, B, C, D Orca Parity RPC Handlers & Domain Types.
 *
 * Covers:
 * - Review Annotations & AI vs Human Attribution
 * - Worktree Checkpoints, Cleanup, Preserved Branches, Multi-Repo, Ports, `falq.yaml`
 * - Plugin & Theme System 2.0 (Catalogs, Declarative Panels, WCAG Theme Derivation)
 * - Reliability & Search (Hibernation, Hang Diagnostics, Cross-Host Session Search, Host Boundary)
 */
import * as Effect from "effect/Effect";

import {
  type DeclarativePanelDocument,
  type PanelValidationReport,
  validateDeclarativePanel,
} from "../plugins/declarativeUi.ts";
import type { FalqClient } from "./client.ts";

// ---- RPC Method Names ----

export const ORCA_PARITY_RPC_METHODS = {
  // Review Annotations
  reviewAnnotationsList: "review.annotations.list",
  reviewAnnotationCreate: "review.annotations.create",
  reviewAnnotationUpdate: "review.annotations.update",
  reviewAnnotationDelete: "review.annotations.delete",
  reviewAnnotationsReanchor: "review.annotations.reanchor",
  reviewAnnotationsSendBatch: "review.annotations.sendBatch",

  // AI vs Human Attribution
  reviewAttributionGet: "review.attribution.get",
  reviewAttributionRecord: "review.attribution.record",

  // Worktrees, Multi-Repo, Ports & Config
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

  // Plugin & Theme System 2.0
  pluginCatalogsList: "plugins.catalogs.list",
  pluginCatalogAdd: "plugins.catalogs.add",
  pluginCatalogRemove: "plugins.catalogs.remove",
  pluginCatalogsRefresh: "plugins.catalogs.refresh",
  pluginCatalogInstall: "plugins.catalogs.install",
  extensionPanelGet: "extensions.panel.get",
  extensionPanelAction: "extensions.panel.action",
  extensionPanelCheck: "extensions.panel.check",
  themeDerive: "theme.derive",

  // Reliability & Search
  hibernationPolicyGet: "hibernation.policy.get",
  hibernationPolicySet: "hibernation.policy.set",
  hibernationSweep: "hibernation.sweep",
  diagnosticsHangsList: "diagnostics.hangs.list",
  diagnosticsHangReport: "diagnostics.hangs.report",
  searchSessions: "search.sessions",
  hostBoundaryGet: "hosts.boundary.get",
  hostBoundaryCheck: "hosts.boundary.check",
} as const;

// ---- Typed Domain Models ----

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
  readonly replies?: ReadonlyArray<{
    readonly id: string;
    readonly author: string;
    readonly body: string;
    readonly created_at: string;
  }>;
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

// ---- Parsing Helpers ----

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const asString = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const asNumber = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const asBoolean = (value: unknown, fallback = false): boolean =>
  typeof value === "boolean" ? value : fallback;

function cleanQuery(
  raw: Record<string, string | number | undefined>,
): Record<string, string | number> | undefined {
  const out: Record<string, string | number> = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined && v !== "") {
      out[k] = v;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function parseReviewAnnotation(raw: unknown): ReviewAnnotation | null {
  const r = asRecord(raw);
  const id = asString(r.id).trim();
  if (!id) return null;
  const statusRaw = asString(r.status, "open");
  const status: ReviewAnnotationStatus =
    statusRaw === "resolved" || statusRaw === "sent" ? statusRaw : "open";
  const sideRaw = asString(r.side);
  const replies = asArray(r.replies).flatMap((entry) => {
    const er = asRecord(entry);
    const body = asString(er.body);
    if (!body) return [];
    return [
      {
        id: asString(er.id, `reply-${Math.random().toString(36).slice(2, 8)}`),
        author: asString(er.author, "user"),
        body,
        created_at: asString(er.created_at),
      },
    ];
  });
  return {
    id,
    thread_id: asString(r.thread_id),
    file_path: asString(r.file_path),
    start_line: Math.max(1, Math.floor(asNumber(r.start_line, 1))),
    end_line: Math.max(1, Math.floor(asNumber(r.end_line, asNumber(r.start_line, 1)))),
    ...(sideRaw === "old" || sideRaw === "new" ? { side: sideRaw } : {}),
    body: asString(r.body),
    ...(typeof r.author === "string" ? { author: r.author } : {}),
    status,
    ...(replies.length > 0 ? { replies } : {}),
    ...(typeof r.anchor_snippet === "string" ? { anchor_snippet: r.anchor_snippet } : {}),
    ...(typeof r.created_at === "string" ? { created_at: r.created_at } : {}),
    ...(typeof r.updated_at === "string" ? { updated_at: r.updated_at } : {}),
  };
}

function parseAttributionRange(raw: unknown): AttributionLineRange | null {
  const r = asRecord(raw);
  const filePath = asString(r.file_path).trim();
  if (!filePath) return null;
  const originRaw = asString(r.origin, "human");
  const origin: AttributionOrigin =
    originRaw === "ai" || originRaw === "mixed" ? originRaw : "human";
  const startLine = Math.max(1, Math.floor(asNumber(r.start_line, 1)));
  return {
    file_path: filePath,
    start_line: startLine,
    end_line: Math.max(startLine, Math.floor(asNumber(r.end_line, startLine))),
    origin,
    ...(typeof r.model === "string" ? { model: r.model } : {}),
    ...(typeof r.author === "string" ? { author: r.author } : {}),
    ...(typeof r.turn_id === "string" ? { turn_id: r.turn_id } : {}),
  };
}

function parseWorktreeCheckpoint(raw: unknown): WorktreeCheckpoint | null {
  const r = asRecord(raw);
  const worktreePath = asString(r.worktree_path).trim();
  if (!worktreePath) return null;
  const statusRaw = asString(r.status, "todo");
  const status: WorktreeCheckpointStatus =
    statusRaw === "in-progress" || statusRaw === "in-review" || statusRaw === "completed"
      ? statusRaw
      : "todo";
  return {
    id: asString(r.id, worktreePath),
    ...(typeof r.project_id === "string" ? { project_id: r.project_id } : {}),
    worktree_path: worktreePath,
    ...(typeof r.branch === "string" ? { branch: r.branch } : {}),
    status,
    summary: asString(r.summary),
    ...(typeof r.updated_at === "string" ? { updated_at: r.updated_at } : {}),
  };
}

// ---- RPC Handler Factory ----

export function orcaParityHandlers(context: { readonly client: FalqClient }) {
  const { client } = context;

  return {
    // ---- Review Annotations ----
    [ORCA_PARITY_RPC_METHODS.reviewAnnotationsList]: (input?: {
      readonly thread_id?: string;
      readonly file_path?: string;
      readonly status?: string;
    }) =>
      client
        .reviewAnnotationsList(
          cleanQuery({
            thread_id: input?.thread_id,
            file_path: input?.file_path,
            status: input?.status,
          }),
        )
        .pipe(
          Effect.map((raw) => ({
            annotations: asArray(raw.annotations)
              .map(parseReviewAnnotation)
              .filter((item): item is ReviewAnnotation => item !== null),
          })),
        ),

    [ORCA_PARITY_RPC_METHODS.reviewAnnotationCreate]: (input: ReviewAnnotationCreateInput) =>
      client.reviewAnnotationCreate({ ...input }).pipe(
        Effect.map((raw) => ({
          ok: asBoolean(raw.ok, true),
          annotation: parseReviewAnnotation(raw.annotation ?? raw),
        })),
      ),

    [ORCA_PARITY_RPC_METHODS.reviewAnnotationUpdate]: (input: ReviewAnnotationUpdateInput) => {
      const { id, ...patch } = input;
      return client.reviewAnnotationUpdate(id, { ...patch }).pipe(
        Effect.map((raw) => ({
          ok: asBoolean(raw.ok, true),
          annotation: parseReviewAnnotation(raw.annotation ?? raw),
        })),
      );
    },

    [ORCA_PARITY_RPC_METHODS.reviewAnnotationDelete]: (input: { readonly id: string }) =>
      client.reviewAnnotationDelete(input.id).pipe(
        Effect.map((raw) => ({
          ok: asBoolean(raw.ok, true),
          id: input.id,
        })),
      ),

    [ORCA_PARITY_RPC_METHODS.reviewAnnotationsReanchor]: (input: {
      readonly thread_id: string;
      readonly file_path?: string;
      readonly diff_patch?: string;
    }) =>
      client.reviewAnnotationsReanchor({ ...input }).pipe(
        Effect.map((raw) => ({
          ok: asBoolean(raw.ok, true),
          reanchored: asNumber(raw.reanchored, 0),
          orphaned: asNumber(raw.orphaned, 0),
          annotations: asArray(raw.annotations)
            .map(parseReviewAnnotation)
            .filter((item): item is ReviewAnnotation => item !== null),
        })),
      ),

    [ORCA_PARITY_RPC_METHODS.reviewAnnotationsSendBatch]: (input: {
      readonly thread_id: string;
      readonly annotation_ids?: ReadonlyArray<string>;
      readonly prompt_prefix?: string;
    }) =>
      client.reviewAnnotationsSendBatch({ ...input }).pipe(
        Effect.map((raw) => ({
          ok: asBoolean(raw.ok, true),
          sent_count: asNumber(raw.sent_count, 0),
          message_id: typeof raw.message_id === "string" ? raw.message_id : undefined,
        })),
      ),

    // ---- AI vs Human Attribution ----
    [ORCA_PARITY_RPC_METHODS.reviewAttributionGet]: (input?: {
      readonly thread_id?: string;
      readonly file_path?: string;
      readonly cwd?: string;
    }) =>
      client
        .reviewAttributionGet(
          cleanQuery({
            thread_id: input?.thread_id,
            file_path: input?.file_path,
            cwd: input?.cwd,
          }),
        )
        .pipe(
          Effect.map((raw) => ({
            ranges: asArray(raw.ranges ?? raw.attributions)
              .map(parseAttributionRange)
              .filter((item): item is AttributionLineRange => item !== null),
            summary: asRecord(raw.summary),
          })),
        ),

    [ORCA_PARITY_RPC_METHODS.reviewAttributionRecord]: (input: {
      readonly thread_id?: string;
      readonly ranges: ReadonlyArray<AttributionLineRange>;
    }) =>
      client.reviewAttributionRecord({ ...input }).pipe(
        Effect.map((raw) => ({
          ok: asBoolean(raw.ok, true),
          recorded: asNumber(raw.recorded, input.ranges.length),
        })),
      ),

    // ---- Worktree Checkpoints, Cleanup, Preserved Branches, Multi-Repo, Ports, falq.yaml ----
    [ORCA_PARITY_RPC_METHODS.worktreeCheckpointsList]: (input?: {
      readonly project_id?: string;
      readonly worktree_path?: string;
      readonly status?: string;
    }) =>
      client
        .worktreeCheckpointsList(
          cleanQuery({
            project_id: input?.project_id,
            worktree_path: input?.worktree_path,
            status: input?.status,
          }),
        )
        .pipe(
          Effect.map((raw) => ({
            checkpoints: asArray(raw.checkpoints)
              .map(parseWorktreeCheckpoint)
              .filter((item): item is WorktreeCheckpoint => item !== null),
          })),
        ),

    [ORCA_PARITY_RPC_METHODS.worktreeCheckpointUpsert]: (input: {
      readonly project_id?: string;
      readonly worktree_path: string;
      readonly branch?: string;
      readonly status: WorktreeCheckpointStatus;
      readonly summary: string;
    }) =>
      client.worktreeCheckpointUpsert({ ...input }).pipe(
        Effect.map((raw) => ({
          ok: asBoolean(raw.ok, true),
          checkpoint: parseWorktreeCheckpoint(raw.checkpoint ?? raw),
        })),
      ),

    [ORCA_PARITY_RPC_METHODS.worktreeCleanupPreview]: (input?: {
      readonly project_id?: string;
      readonly cwd?: string;
      readonly stale_days?: number;
    }) => client.worktreeCleanupPreview(input ? { ...input } : undefined),

    [ORCA_PARITY_RPC_METHODS.worktreeCleanupRun]: (input?: {
      readonly project_id?: string;
      readonly cwd?: string;
      readonly paths?: ReadonlyArray<string>;
      readonly preserve_unmerged?: boolean;
    }) => client.worktreeCleanupRun(input ? { ...input } : undefined),

    [ORCA_PARITY_RPC_METHODS.worktreePreservedBranchesList]: (input?: {
      readonly project_id?: string;
      readonly cwd?: string;
    }) =>
      client
        .worktreePreservedBranchesList(
          cleanQuery({
            project_id: input?.project_id,
            cwd: input?.cwd,
          }),
        )
        .pipe(
          Effect.map((raw) => ({
            branches: asArray(raw.branches) as ReadonlyArray<PreservedBranchEntry>,
          })),
        ),

    [ORCA_PARITY_RPC_METHODS.worktreePreservedBranchResolve]: (input: {
      readonly id?: string;
      readonly branch: string;
      readonly cwd?: string;
      readonly action: "keep" | "delete" | "force_delete" | "restore";
    }) => client.worktreePreservedBranchResolve({ ...input }),

    [ORCA_PARITY_RPC_METHODS.multiRepoScan]: (input: {
      readonly root_path: string;
      readonly max_depth?: number;
    }) => client.multiRepoScan({ ...input }),

    [ORCA_PARITY_RPC_METHODS.multiRepoCreateTaskFolder]: (input: {
      readonly name: string;
      readonly root_path?: string;
      readonly repos: ReadonlyArray<{
        readonly path: string;
        readonly branch?: string;
        readonly base_ref?: string;
      }>;
    }) => client.multiRepoCreateTaskFolder({ ...input }),

    [ORCA_PARITY_RPC_METHODS.worktreePortsList]: (input?: {
      readonly cwd?: string;
      readonly worktree_path?: string;
      readonly project_id?: string;
    }) =>
      client
        .worktreePortsList(
          cleanQuery({
            cwd: input?.cwd,
            worktree_path: input?.worktree_path,
            project_id: input?.project_id,
          }),
        )
        .pipe(
          Effect.map((raw) => ({
            ports: asArray(raw.ports) as ReadonlyArray<WorktreePortEntry>,
          })),
        ),

    [ORCA_PARITY_RPC_METHODS.worktreeConfigGet]: (input?: {
      readonly cwd?: string;
      readonly project_id?: string;
    }) =>
      client.worktreeConfigGet(
        cleanQuery({
          cwd: input?.cwd,
          project_id: input?.project_id,
        }),
      ),

    // ---- Plugin & Theme System 2.0 ----
    [ORCA_PARITY_RPC_METHODS.pluginCatalogsList]: () =>
      client.pluginCatalogsList().pipe(
        Effect.map((raw) => ({
          catalogs: asArray(raw.catalogs) as ReadonlyArray<PluginCatalogSource>,
        })),
      ),

    [ORCA_PARITY_RPC_METHODS.pluginCatalogAdd]: (input: {
      readonly url: string;
      readonly ref?: string;
      readonly name?: string;
    }) => client.pluginCatalogAdd({ ...input }),

    [ORCA_PARITY_RPC_METHODS.pluginCatalogRemove]: (input: { readonly id: string }) =>
      client.pluginCatalogRemove(input.id),

    [ORCA_PARITY_RPC_METHODS.pluginCatalogsRefresh]: (input?: { readonly id?: string }) =>
      client.pluginCatalogsRefresh(input ? { ...input } : undefined),

    [ORCA_PARITY_RPC_METHODS.pluginCatalogInstall]: (input: {
      readonly catalog_id?: string;
      readonly entry_id: string;
      readonly ref?: string;
      readonly kind?: "plugin" | "mode" | "theme";
    }) => client.pluginCatalogInstall({ ...input }),

    [ORCA_PARITY_RPC_METHODS.extensionPanelGet]: (input: {
      readonly id: string;
      readonly slot?: string;
      readonly thread_id?: string;
      readonly cwd?: string;
    }) =>
      client
        .extensionPanelGet(
          input.id,
          cleanQuery({
            slot: input.slot,
            thread_id: input.thread_id,
            cwd: input.cwd,
          }),
        )
        .pipe(
          Effect.map((raw) => ({
            document: (raw.document ?? raw.panel ?? raw) as DeclarativePanelDocument,
            raw,
          })),
        ),

    [ORCA_PARITY_RPC_METHODS.extensionPanelAction]: (input: {
      readonly id: string;
      readonly action: string;
      readonly payload?: Readonly<Record<string, unknown>>;
      readonly form_values?: Readonly<Record<string, unknown>>;
    }) =>
      client.extensionPanelAction(input.id, {
        action: input.action,
        ...(input.payload !== undefined ? { payload: input.payload } : {}),
        ...(input.form_values !== undefined ? { form_values: input.form_values } : {}),
      }),

    [ORCA_PARITY_RPC_METHODS.extensionPanelCheck]: (input: {
      readonly id: string;
      readonly document: unknown;
    }) =>
      client.extensionPanelCheck(input.id, { document: input.document }).pipe(
        Effect.map((raw) => ({
          server: raw,
          local: validateDeclarativePanel(input.document) as PanelValidationReport,
        })),
      ),

    [ORCA_PARITY_RPC_METHODS.themeDerive]: (input: ThemeDeriveInput) =>
      client.themeDerive({ ...input }),

    // ---- Reliability & Search ----
    [ORCA_PARITY_RPC_METHODS.hibernationPolicyGet]: () => client.hibernationPolicyGet(),

    [ORCA_PARITY_RPC_METHODS.hibernationPolicySet]: (input: HibernationPolicy) =>
      client.hibernationPolicySet({ ...input }),

    [ORCA_PARITY_RPC_METHODS.hibernationSweep]: (input?: {
      readonly dry_run?: boolean;
      readonly force?: boolean;
    }) => client.hibernationSweep(input ? { ...input } : undefined),

    [ORCA_PARITY_RPC_METHODS.diagnosticsHangsList]: (input?: {
      readonly limit?: number;
      readonly thread_id?: string;
    }) =>
      client.diagnosticsHangsList(
        cleanQuery({
          limit: input?.limit,
          thread_id: input?.thread_id,
        }),
      ),

    [ORCA_PARITY_RPC_METHODS.diagnosticsHangReport]: (input: {
      readonly thread_id?: string;
      readonly duration_ms: number;
      readonly surface?: string;
      readonly stack?: string;
      readonly detail?: string;
    }) => client.diagnosticsHangReport({ ...input }),

    [ORCA_PARITY_RPC_METHODS.searchSessions]: (input: {
      readonly q: string;
      readonly harness?: string;
      readonly project_id?: string;
      readonly branch?: string;
      readonly host_id?: string;
      readonly limit?: number;
    }) =>
      client
        .searchSessions(
          cleanQuery({
            q: input.q,
            harness: input.harness,
            project_id: input.project_id,
            branch: input.branch,
            host_id: input.host_id,
            limit: input.limit,
          }),
        )
        .pipe(
          Effect.map((raw) => ({
            hits: asArray(raw.hits ?? raw.sessions ?? raw.results) as ReadonlyArray<SessionSearchHit>,
            total: asNumber(raw.total, asArray(raw.hits ?? raw.sessions ?? raw.results).length),
          })),
        ),

    [ORCA_PARITY_RPC_METHODS.hostBoundaryGet]: (input?: { readonly host_id?: string }) =>
      client.hostBoundaryGet(cleanQuery({ host_id: input?.host_id })),

    [ORCA_PARITY_RPC_METHODS.hostBoundaryCheck]: (input: {
      readonly host_id?: string;
      readonly path?: string;
      readonly action?: string;
    }) => client.hostBoundaryCheck({ ...input }),
  };
}

export type OrcaParityHandlers = ReturnType<typeof orcaParityHandlers>;
