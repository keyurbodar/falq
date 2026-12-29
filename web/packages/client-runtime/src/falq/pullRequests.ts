/** Full GitHub PR RPC handlers over Falq's pure-Blood `/api/v1/pull-requests/*` & `/api/v1/git/pr/*` routes. */
import { GitRefName, ProjectId, ThreadId } from "@falq/contracts/baseSchemas";
import type {
  GitPreparePullRequestThreadResult,
  GitResolvePullRequestResult,
  GitResolvedPullRequest,
} from "@falq/contracts/git";
import { ProviderInstanceId } from "@falq/contracts/providerInstance";
import {
  type PullRequestActivity,
  type PullRequestActor,
  type PullRequestArtifacts,
  type PullRequestChangeBreakdown,
  type PullRequestChecks,
  type PullRequestChecksState,
  type PullRequestDetail,
  type PullRequestDiffStat,
  type PullRequestFileViewed,
  type PullRequestFilterOptions,
  type PullRequestLabel,
  type PullRequestLabelCandidate,
  type PullRequestListEntry,
  type PullRequestListProjectError,
  type PullRequestListResult,
  type PullRequestMergeability,
  PullRequestOperationError,
  type PullRequestPreview,
  type PullRequestProviderSummary,
  type PullRequestReferenceCandidate,
  type PullRequestRefreshSignal,
  type PullRequestReviewDecision,
  type PullRequestReviewerCandidate,
  type PullRequestStack,
  type PullRequestStackMembership,
  type PullRequestSummary,
  type PullRequestThreadCommentsResult,
  type PullRequestVisibility,
} from "@falq/contracts/pullRequest";
import type {
  PullRequestReviewGuide,
  PullRequestReviewGuideAttention,
  PullRequestReviewGuideResult,
  PullRequestReviewGuideRun,
  PullRequestReviewGuideStop,
} from "@falq/contracts/pullRequestReviewGuide";
import { WS_METHODS } from "@falq/contracts/rpc";
import {
  type SourceControlDiscoveryResult,
  SourceControlProviderKind,
} from "@falq/contracts/sourceControl";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { FalqClient } from "./client.ts";
import { falqRejection } from "./errors.ts";
import { FALQ_BUILTIN_HARNESS, FALQ_DEFAULT_MODEL } from "./mapping.ts";
import { type Handlers, listening } from "./rpc.ts";
import type { FalqStore } from "./store.ts";
import { projectIdOf } from "./store.ts";
import type { FalqPrViewReply } from "./wire.ts";

const GITHUB_PROVIDER = SourceControlProviderKind.make("github");

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const asString = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const asNonNegInt = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;

const asPositiveInt = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return parsed >= 1 ? parsed : null;
  }
  return null;
};

const prStateOf = (state: string): "open" | "closed" | "merged" => {
  const normalized = state.trim().toLowerCase();
  return normalized === "merged" ? "merged" : normalized === "closed" ? "closed" : "open";
};

function mapPrActor(raw: unknown): PullRequestActor | null {
  if (typeof raw === "string") {
    const login = raw.trim();
    return login === "" ? null : { login, name: null, avatarUrl: null };
  }
  const rec = asRecord(raw);
  const login = asString(rec.login ?? rec.username).trim();
  if (login === "") return null;
  const name = asString(rec.name ?? rec.displayName).trim() || null;
  const avatarUrl = asString(rec.avatarUrl ?? rec.avatar_url).trim() || null;
  return {
    login,
    name,
    avatarUrl,
    ...(typeof (rec.isBot ?? rec.is_bot) === "boolean"
      ? { isBot: Boolean(rec.isBot ?? rec.is_bot) }
      : {}),
  };
}

function mapPrLabel(raw: unknown): PullRequestLabel | null {
  if (typeof raw === "string") {
    const name = raw.trim();
    return name === "" ? null : { name, color: null };
  }
  const rec = asRecord(raw);
  const name = asString(rec.name).trim();
  if (name === "") return null;
  const color = asString(rec.color).trim() || null;
  return {
    name,
    color,
    ...(typeof rec.description === "string" ? { description: rec.description } : {}),
  };
}

function mapPrReferenceCandidate(raw: unknown): PullRequestReferenceCandidate | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    const match = trimmed.match(/([#!])(\d+)$/);
    if (!match) return null;
    const sigil = match[1];
    const num = Number.parseInt(match[2] ?? "0", 10);
    if (!Number.isFinite(num) || num < 1) return null;
    return {
      reference: `${sigil}${num}`,
      kind: "change-request",
      number: num,
      title: trimmed,
      state: "open",
    };
  }
  const rec = asRecord(raw);
  const num = asPositiveInt(rec.number);
  const reference = asString(rec.reference, num !== null ? `#${num}` : "").trim();
  if (reference === "" || num === null) return null;
  return {
    reference,
    kind: rec.kind === "issue" ? "issue" : "change-request",
    number: num,
    title: asString(rec.title, reference),
    state: prStateOf(asString(rec.state, "open")),
  };
}

function mapMergeability(raw: unknown): PullRequestMergeability {
  const s = asString(raw).trim().toLowerCase();
  if (s === "mergeable") return "mergeable";
  if (s === "conflicting") return "conflicting";
  return "unknown";
}

function mapReviewDecision(raw: unknown): PullRequestReviewDecision | undefined {
  const s = asString(raw).trim().toLowerCase().replace(/_/g, "-");
  if (s === "approved" || s === "changes-requested" || s === "review-required") return s;
  return undefined;
}

function mapChecksState(raw: unknown): PullRequestChecksState | undefined {
  const s = asString(raw).trim().toLowerCase();
  if (s === "passing" || s === "failing" || s === "pending") return s;
  return undefined;
}

function mapVisibility(raw: unknown): PullRequestVisibility | undefined {
  const s = asString(raw).trim().toLowerCase();
  if (s === "public" || s === "private") return s;
  return undefined;
}

function mapStackMembership(raw: unknown): PullRequestStackMembership | undefined {
  const rec = asRecord(raw);
  const number = asPositiveInt(rec.number);
  const position = asPositiveInt(rec.position);
  const size = asPositiveInt(rec.size);
  const base = asString(rec.base).trim();
  if (number === null || position === null || size === null || base === "") return undefined;
  return { number, position, size, base: GitRefName.make(base) };
}

function mapReviewGuideAttention(raw: unknown): PullRequestReviewGuideAttention | null {
  const rec = asRecord(raw);
  const note = asString(rec.note).trim();
  if (note === "") return null;
  const kindRaw = asString(rec.kind).trim();
  const kind: PullRequestReviewGuideAttention["kind"] =
    kindRaw === "tradeoff" ||
    kindRaw === "contract" ||
    kindRaw === "product" ||
    kindRaw === "accessibility"
      ? kindRaw
      : "risk";
  return { kind, note };
}

function decodeReviewGuideRun(raw: unknown): PullRequestReviewGuideRun | null {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = asRecord(raw);
  const headSha = asString(rec.headSha ?? rec.head_sha).trim();
  if (headSha === "") return null;
  if (rec._tag === "Running") {
    const startedAt = asString(rec.startedAt ?? rec.started_at).trim();
    if (startedAt === "") return null;
    return { _tag: "Running", headSha, startedAt };
  }
  if (rec._tag === "Failed") {
    const failedAt = asString(rec.failedAt ?? rec.failed_at).trim();
    const detail = asString(rec.detail).trim() || "Review guide generation failed.";
    if (failedAt === "") return null;
    return { _tag: "Failed", headSha, failedAt, detail };
  }
  return null;
}

export function decodePullRequestReviewGuideResult(
  raw: Record<string, unknown>,
  nowIso: string,
): PullRequestReviewGuideResult {
  const rawHeadSha = asString(
    raw.currentHeadSha ?? raw.current_head_sha ?? raw.headSha ?? raw.head_sha,
  ).trim();
  const currentHeadSha = rawHeadSha === "" ? null : rawHeadSha;
  const run = decodeReviewGuideRun(raw.run);

  if (raw.guide !== null && raw.guide !== undefined && typeof raw.guide === "object") {
    const g = asRecord(raw.guide);
    const guideHeadSha = asString(g.headSha ?? g.head_sha, currentHeadSha ?? "HEAD").trim() || "HEAD";
    const generatedAt = asString(g.generatedAt ?? g.generated_at, nowIso).trim() || nowIso;
    const msRec = asRecord(g.modelSelection ?? g.model_selection);
    const instanceId = asString(msRec.instanceId ?? msRec.instance_id, FALQ_BUILTIN_HARNESS).trim() || FALQ_BUILTIN_HARNESS;
    const model = asString(msRec.model, FALQ_DEFAULT_MODEL).trim() || FALQ_DEFAULT_MODEL;
    const stops: Array<PullRequestReviewGuideStop> = asArray(g.stops).flatMap((entry) => {
      const s = asRecord(entry);
      const title = asString(s.title).trim();
      if (title === "") return [];
      const files = asArray(s.files).flatMap((f) => {
        const fr = asRecord(f);
        const path = asString(fr.path);
        if (path === "") return [];
        const note = typeof fr.note === "string" ? fr.note : undefined;
        return [{ path, ...(note !== undefined ? { note } : {}) }];
      });
      const excerpts = asArray(s.excerpts).flatMap((ex) => {
        const er = asRecord(ex);
        const path = asString(er.path);
        const start = asPositiveInt(er.start);
        const end = asPositiveInt(er.end);
        if (path === "" || start === null || end === null) return [];
        return [
          {
            path,
            side: er.side === "old" ? ("old" as const) : ("new" as const),
            start,
            end,
            caption: asString(er.caption),
          },
        ];
      });
      const notes = asArray(s.notes).flatMap((n) => {
        const nr = asRecord(n);
        const path = asString(nr.path);
        const line = asPositiveInt(nr.line);
        const noteTitle = asString(nr.title).trim();
        if (path === "" || line === null || noteTitle === "") return [];
        return [{ path, line, title: noteTitle, body: asString(nr.body) }];
      });
      const questions = asArray(s.questions)
        .map((q) => asString(q).trim())
        .filter((q) => q !== "");
      return [
        {
          title,
          summary: asString(s.summary),
          attention: mapReviewGuideAttention(s.attention),
          excerpts,
          files,
          notes,
          questions,
        },
      ];
    });
    const guide: PullRequestReviewGuide = {
      headSha: guideHeadSha,
      generatedAt,
      modelSelection: {
        instanceId: ProviderInstanceId.make(instanceId),
        model,
      },
      stops,
    };
    return { guide, run, currentHeadSha: currentHeadSha ?? guideHeadSha };
  }

  // Blood `/api/v1/github/prs/{number}/guide` shape: `{ ok, number, head_sha, cached, summary, risk_areas, files }`.
  const summary = asString(raw.summary).trim();
  const riskAreas = asArray(raw.risk_areas)
    .map((r) => asString(r).trim())
    .filter((r) => r !== "");
  const files = asArray(raw.files).flatMap((f) => {
    const fr = asRecord(f);
    const path = asString(fr.path);
    if (path === "") return [];
    const additions = asNonNegInt(fr.additions, 0);
    const deletions = asNonNegInt(fr.deletions, 0);
    const group = asString(fr.group).trim();
    const note =
      group !== ""
        ? `+${additions}/-${deletions} (${group})`
        : additions > 0 || deletions > 0
          ? `+${additions}/-${deletions}`
          : undefined;
    return [{ path, ...(note !== undefined ? { note } : {}) }];
  });

  if (summary !== "" || riskAreas.length > 0 || files.length > 0) {
    const guideHeadSha = currentHeadSha ?? "HEAD";
    const guide: PullRequestReviewGuide = {
      headSha: guideHeadSha,
      generatedAt: nowIso,
      modelSelection: {
        instanceId: ProviderInstanceId.make(FALQ_BUILTIN_HARNESS),
        model: FALQ_DEFAULT_MODEL,
      },
      stops: [
        {
          title: "Review overview",
          summary: summary || "Pull request review guide",
          attention:
            riskAreas[0] !== undefined ? { kind: "risk", note: riskAreas[0] } : null,
          excerpts: [],
          files,
          notes: [],
          questions: riskAreas.slice(1),
        },
      ],
    };
    return { guide, run, currentHeadSha };
  }

  return { guide: null, run, currentHeadSha };
}

export function decodePullRequestArtifacts(
  raw: Record<string, unknown>,
  fallbackHeadSha?: string,
): PullRequestArtifacts {
  const nativeItems = raw.items ?? raw.artifacts;
  if (Array.isArray(nativeItems)) {
    return {
      items: nativeItems.map((entry, idx) => {
        const rec = asRecord(entry);
        const number = asPositiveInt(rec.number) ?? idx + 1;
        return {
          number,
          name: asString(rec.name, `artifact-${idx + 1}`),
          author: typeof rec.author === "string" ? rec.author : null,
          commitSha:
            typeof (rec.commitSha ?? rec.commit_sha) === "string"
              ? String(rec.commitSha ?? rec.commit_sha)
              : null,
          markdown: typeof rec.markdown === "string" ? rec.markdown : null,
          ...(typeof (rec.htmlUpdatedAt ?? rec.html_updated_at) === "string"
            ? { htmlUpdatedAt: String(rec.htmlUpdatedAt ?? rec.html_updated_at) }
            : {}),
        };
      }),
      hasNextPage: raw.hasNextPage === true || raw.has_next_page === true,
      ...(typeof raw.html === "string" ? { html: raw.html } : {}),
    };
  }

  // Blood `/api/v1/github/prs/{number}/artifacts` shape: `{ ok, number, checks, failed_logs }`.
  const items: Array<PullRequestArtifacts["items"][number]> = [];
  let seq = 1;
  for (const entry of asArray(raw.failed_logs)) {
    const rec = asRecord(entry);
    const runId = asString(rec.run_id ?? rec.runId, String(seq)).trim() || String(seq);
    const log = asString(rec.log);
    items.push({
      number: seq++,
      name: `Failed CI log (run ${runId})`,
      author: "github-actions",
      commitSha: fallbackHeadSha ?? null,
      markdown: log === "" ? null : `\`\`\`text\n${log}\n\`\`\``,
    });
  }
  for (const entry of asArray(raw.checks)) {
    const rec = asRecord(entry);
    const name = asString(rec.name, `check-${seq}`).trim() || `check-${seq}`;
    const state = asString(rec.state).trim();
    const bucket = asString(rec.bucket).trim();
    const workflow = asString(rec.workflow).trim();
    const description = asString(rec.description).trim();
    const link = asString(rec.link).trim();
    const updatedAt = asString(rec.completed_at ?? rec.started_at).trim();
    const lines = [
      `**Status:** ${state || bucket || "unknown"}`,
      ...(description !== "" ? [description] : []),
      ...(link !== "" ? [`[View check](${link})`] : []),
    ];
    items.push({
      number: seq++,
      name,
      author: workflow === "" ? null : workflow,
      commitSha: fallbackHeadSha ?? null,
      markdown: lines.join("\n\n"),
      ...(updatedAt !== "" ? { htmlUpdatedAt: updatedAt } : {}),
    });
  }
  return {
    items,
    hasNextPage: raw.hasNextPage === true || raw.has_next_page === true,
    ...(typeof raw.html === "string" ? { html: raw.html } : {}),
  };
}

export function decodePullRequestStack(
  raw: Record<string, unknown>,
  fallback: { readonly host?: string; readonly repository: string; readonly number: number },
): PullRequestStack | null {
  const defaultUrl = `https://${fallback.host ?? "github.com"}/${fallback.repository}/pull/${fallback.number}`;
  const mapLayer = (item: unknown): PullRequestStack["layers"][number] => {
    const layer = asRecord(item);
    const headRaw = asString(
      layer.headBranch ?? layer.head_branch ?? layer.headRefName ?? layer.head_ref,
      "HEAD",
    ).trim();
    const headSha = asString(layer.headSha ?? layer.head_sha ?? layer.headRefOid).trim();
    return {
      number: asPositiveInt(layer.number) ?? fallback.number,
      ...(typeof layer.title === "string" ? { title: layer.title } : {}),
      ...(typeof (layer.isDraft ?? layer.is_draft) === "boolean"
        ? { isDraft: Boolean(layer.isDraft ?? layer.is_draft) }
        : {}),
      ...(headSha !== "" ? { headSha } : {}),
      headBranch: GitRefName.make(headRaw === "" ? "HEAD" : headRaw),
      state: prStateOf(asString(layer.state, "open")),
    };
  };

  // Blood `/api/v1/github/prs/{number}/stack` returns `stack: Array<{ number, title, headRefName, baseRefName, state, url, is_current }>`.
  if (Array.isArray(raw.stack)) {
    if (raw.stack.length === 0) return null;
    const first = asRecord(raw.stack[0]);
    const current =
      raw.stack.find((item) => {
        const rec = asRecord(item);
        return rec.is_current === true || asPositiveInt(rec.number) === fallback.number;
      }) ?? raw.stack[0];
    const currentRec = asRecord(current);
    const baseRaw = asString(
      first.baseRefName ?? first.base_ref ?? first.baseBranch ?? first.base_branch,
      "main",
    ).trim();
    const url = asString(currentRec.url, defaultUrl).trim() || defaultUrl;
    return {
      id: `stack-${fallback.number}`,
      number: asPositiveInt(raw.number) ?? fallback.number,
      url,
      base: GitRefName.make(baseRaw === "" ? "main" : baseRaw),
      layers: raw.stack.map(mapLayer),
    };
  }

  const stackRec =
    raw.stack === null
      ? null
      : raw.stack && typeof raw.stack === "object"
        ? asRecord(raw.stack)
        : Array.isArray(raw.layers)
          ? raw
          : null;
  if (stackRec === null) return null;
  const layersRaw = asArray(stackRec.layers);
  const baseRaw = asString(stackRec.base, "main").trim();
  return {
    id: asString(stackRec.id, `stack-${fallback.number}`).trim() || `stack-${fallback.number}`,
    number: asPositiveInt(stackRec.number) ?? fallback.number,
    url: asString(stackRec.url, defaultUrl).trim() || defaultUrl,
    base: GitRefName.make(baseRaw === "" ? "main" : baseRaw),
    layers: layersRaw.map(mapLayer),
  };
}

export function decodePullRequestListStats(
  raw: Record<string, unknown>,
  refs: ReadonlyArray<{
    readonly projectId: ProjectId;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  }>,
): { readonly stats: Array<PullRequestDiffStat> } {
  const byRepoNum = new Map<string, (typeof refs)[number]>();
  for (const ref of refs) {
    byRepoNum.set(`${ref.repository.toLowerCase()}#${ref.number}`, ref);
  }
  const fallbackRef = refs[0];
  const stats: Array<PullRequestDiffStat> = [];
  for (const entry of asArray(raw.stats)) {
    const rec = asRecord(entry);
    const num = asPositiveInt(rec.number);
    if (num === null) continue;
    const repository = asString(rec.repository ?? rec.repo, fallbackRef?.repository ?? "").trim();
    if (repository === "") continue;
    const matched = byRepoNum.get(`${repository.toLowerCase()}#${num}`);
    const pidRaw = asString(rec.projectId ?? rec.project_id).trim();
    const projectId =
      pidRaw !== ""
        ? ProjectId.make(pidRaw)
        : matched?.projectId ?? fallbackRef?.projectId;
    if (projectId === undefined) continue;
    const host = asString(rec.host, matched?.host ?? fallbackRef?.host ?? "").trim();
    stats.push({
      projectId,
      ...(host !== "" ? { host } : {}),
      repository,
      number: num,
      additions: asNonNegInt(rec.additions, 0),
      deletions: asNonNegInt(rec.deletions, 0),
    });
  }
  return { stats };
}

export function decodePullRequestFilterOptions(
  raw: Record<string, unknown>,
): PullRequestFilterOptions {
  return {
    labels: asArray(raw.labels)
      .map(mapPrLabel)
      .filter((item): item is PullRequestLabel => item !== null),
    authors: asArray(raw.authors)
      .map(mapPrActor)
      .filter((item): item is PullRequestActor => item !== null),
    references: asArray(raw.references)
      .map(mapPrReferenceCandidate)
      .filter((item): item is PullRequestReferenceCandidate => item !== null),
    truncated: raw.truncated === true,
  };
}

const prOpError =
  (operation: string) => (error: { readonly message: string; readonly reason?: string }) =>
    new PullRequestOperationError({
      operation,
      detail: error.message.trim() || `Pull request ${operation} failed.`,
      ...(error.reason === "not-found" ? { reason: "not-found" as const } : {}),
      cause: error,
    });

function mapResolvedPr(raw: {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly base_ref: string;
  readonly head_ref: string;
  readonly state: string;
}): GitResolvedPullRequest {
  return {
    number: raw.number,
    title: raw.title.trim() || `PR #${raw.number}`,
    url: raw.url,
    baseBranch: raw.base_ref || "main",
    headBranch: raw.head_ref || "HEAD",
    state: prStateOf(raw.state),
  };
}

export function pullRequestHandlers(context: {
  readonly client: FalqClient;
  readonly store: FalqStore;
}): Handlers {
  const { client, store } = context;

  /** Resolves the project's `cwd` so Blood can locate repo/host context alongside `projectId`. */
  const withCwd = <T extends { readonly projectId: ProjectId }>(input: T) => {
    const cwd = store.project(input.projectId)?.cwd;
    return cwd === undefined ? input : { ...input, cwd };
  };

  let refreshRevision = 0;
  let linkedRefreshRevision = 0;
  const discoveredViewers = new Map<string, string>();
  let defaultViewer: string | null = null;
  const resolveViewer = (host: string): string =>
    discoveredViewers.get(host.toLowerCase()) ?? defaultViewer ?? "viewer";

  const PR_VIEW_TTL_MS = 2_000;
  const prViewInflight = new Map<string, Promise<FalqPrViewReply | null>>();
  const prViewCache = new Map<
    string,
    { readonly reply: FalqPrViewReply; readonly expiresAtMs: number }
  >();
  let prViewUnsupported = false;

  const prViewKeyOf = (input: {
    readonly projectId: ProjectId;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  }) =>
    `${input.projectId}:${(input.host?.trim() || "github.com").toLowerCase()}:${input.repository.trim().toLowerCase()}:${input.number}`;

  const invalidatePrViewCache = () => {
    prViewCache.clear();
    prViewInflight.clear();
  };

  store.listenEvents((event) => {
    if (event.event === "pull_request_refreshed" || event.event === "pr_checks_updated") {
      invalidatePrViewCache();
    }
  });

  /**
   * 1-RTT combined PR view (`POST /api/v1/pull-requests/view`), coalesced across concurrent
   * `summary`/`detail`/`preview`/`checks`/`activity`/`filesViewed` reads when opening a PR,
   * with automatic fallback to individual calls on HTTP 404/405.
   */
  const fetchPrView = (input: {
    readonly projectId: ProjectId;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  }): Effect.Effect<FalqPrViewReply | null> => {
    if (prViewUnsupported) return Effect.succeed(null);
    const key = prViewKeyOf(input);
    const cached = prViewCache.get(key);
    if (cached !== undefined && Date.now() < cached.expiresAtMs) {
      return Effect.succeed(cached.reply);
    }
    const existing = prViewInflight.get(key);
    if (existing !== undefined) {
      return Effect.promise(() => existing);
    }
    const payload = withCwd({
      projectId: input.projectId,
      ...(input.host !== undefined ? { host: input.host } : {}),
      repository: input.repository,
      number: input.number,
    });
    const promise = Effect.runPromise(
      client.pullRequestView(payload).pipe(
        Effect.tap((reply) =>
          Effect.sync(() => {
            prViewCache.set(key, { reply, expiresAtMs: Date.now() + PR_VIEW_TTL_MS });
            if (reply.checks !== undefined) {
              store.setPrChecks(
                input.host ?? "github.com",
                input.repository,
                input.number,
                reply.checks,
              );
            }
          }),
        ),
        Effect.catchTag("FalqUnsupportedError", () =>
          Effect.sync(() => {
            prViewUnsupported = true;
            return null;
          }),
        ),
        Effect.catch(() => Effect.succeed(null)),
      ),
    ).finally(() => {
      if (prViewInflight.get(key) === promise) prViewInflight.delete(key);
    });
    prViewInflight.set(key, promise);
    return Effect.promise(() => promise);
  };

  const mapFilesViewed = (
    files: ReadonlyArray<unknown>,
    truncated: boolean,
  ): { readonly files: Array<PullRequestFileViewed>; readonly truncated: boolean } => ({
    files: files.flatMap((entry): Array<PullRequestFileViewed> => {
      if (typeof entry !== "object" || entry === null) return [];
      const item = entry as Record<string, unknown>;
      const path = typeof item.path === "string" ? item.path : "";
      if (path === "") return [];
      const rawState = typeof item.state === "string" ? item.state.toLowerCase() : "";
      const state: PullRequestFileViewed["state"] =
        rawState === "viewed"
          ? "viewed"
          : rawState === "dismissed"
            ? "dismissed"
            : "unviewed";
      return [{ path, state }];
    }),
    truncated,
  });

  return {
    // ---- list / filter ----
    [WS_METHODS.pullRequestsList]: (input) => {
      const requestedProjectIds =
        input.projectId !== undefined
          ? new Set<string>([input.projectId])
          : input.projectIds !== undefined && input.projectIds.length > 0
            ? new Set<string>(input.projectIds)
            : null;
      const activeProjects = store
        .projects()
        .filter((project) => requestedProjectIds === null || requestedProjectIds.has(project.id));
      const repositories = activeProjects.flatMap((project) => {
        const identity = store.projectIdentity(project.id);
        const owner = identity?.owner.trim() ?? "";
        const name = identity?.name.trim() ?? "";
        if (owner === "" || name === "") return [];
        const host = identity?.host.trim() || "github.com";
        return [
          {
            projectId: project.id,
            cwd: project.cwd,
            host,
            repository: `${owner}/${name}`,
          },
        ];
      });
      return client
        .pullRequestsList({
          state: input.state,
          ...(input.involvement !== undefined ? { involvement: input.involvement } : {}),
          ...(input.filters !== undefined ? { filters: input.filters } : {}),
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          ...(input.projectIds !== undefined ? { projectIds: input.projectIds } : {}),
          ...(input.host !== undefined ? { host: input.host } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.cursors !== undefined ? { cursors: input.cursors } : {}),
          ...(input.query !== undefined ? { query: input.query } : {}),
          projects: activeProjects.map((project) => ({
            projectId: project.id,
            cwd: project.cwd,
            title: project.name.trim() || project.cwd,
          })),
          repositories,
        })
        .pipe(
          Effect.map((raw): PullRequestListResult => {
            const nowIso = new Date(store.now()).toISOString();
            const fallbackProject = activeProjects[0];
            const fallbackProjectId =
              input.projectId ??
              (fallbackProject !== undefined
                ? ProjectId.make(fallbackProject.id)
                : ProjectId.make("default"));
            const viewers: Record<string, string> = {};
            for (const [k, v] of Object.entries(asRecord(raw.viewers))) {
              if (typeof v === "string" && v.trim() !== "") viewers[k] = v.trim();
            }
            const nextCursors: Record<string, string> = {};
            for (const [k, v] of Object.entries(asRecord(raw.nextCursors ?? raw.next_cursors))) {
              if (typeof v === "string" && v.trim() !== "") nextCursors[k] = v.trim();
            }
            const providers: Array<PullRequestProviderSummary> = asArray(raw.providers).flatMap(
              (item) => {
                const rec = asRecord(item);
                const host = asString(rec.host).trim();
                if (host === "") return [];
                const kindRaw = asString(rec.kind, "github").trim() || "github";
                const projectCount = asPositiveInt(rec.projectCount ?? rec.project_count) ?? 1;
                const detail = asString(rec.detail).trim() || null;
                const projectIdsRaw = asArray(rec.projectIds ?? rec.project_ids)
                  .map((id) => asString(id).trim())
                  .filter((id) => id !== "")
                  .map((id) => ProjectId.make(id));
                return [
                  {
                    host,
                    kind: SourceControlProviderKind.make(kindRaw),
                    searchesOnHost: rec.searchesOnHost === true || rec.searches_on_host === true,
                    projectCount,
                    ...(projectIdsRaw.length > 0 ? { projectIds: projectIdsRaw } : {}),
                    configured: rec.configured !== false,
                    detail,
                  },
                ];
              },
            );
            const entries: Array<PullRequestListEntry> = asArray(
              raw.entries ?? raw.pullRequests ?? raw.pull_requests ?? raw.prs,
            ).flatMap((item) => {
              const rec = asRecord(item);
              const number = asPositiveInt(rec.number);
              if (number === null) return [];
              const host = asString(rec.host, input.host ?? "github.com").trim() || "github.com";
              const repository =
                asString(rec.repository ?? rec.repo, repositories[0]?.repository ?? "").trim();
              if (repository === "") return [];
              const pidStr = asString(rec.projectId ?? rec.project_id).trim();
              const matchedRepo = repositories.find(
                (r) => r.repository.toLowerCase() === repository.toLowerCase(),
              );
              const projectId =
                pidStr !== ""
                  ? ProjectId.make(pidStr)
                  : matchedRepo !== undefined
                    ? ProjectId.make(matchedRepo.projectId)
                    : fallbackProjectId;
              const project = store.project(projectId);
              const projectTitle =
                asString(
                  rec.projectTitle ?? rec.project_title,
                  project?.name.trim() || project?.cwd || projectId,
                ).trim() || projectId;
              const title = asString(rec.title, `PR #${number}`).trim() || `PR #${number}`;
              const url =
                asString(rec.url ?? rec.html_url, `https://${host}/${repository}/pull/${number}`)
                  .trim() || `https://${host}/${repository}/pull/${number}`;
              const headBranch =
                asString(
                  rec.headBranch ?? rec.head_branch ?? rec.headRefName ?? rec.head_ref,
                  "HEAD",
                ).trim() || "HEAD";
              const baseBranch =
                asString(
                  rec.baseBranch ?? rec.base_branch ?? rec.baseRefName ?? rec.base_ref,
                  "main",
                ).trim() || "main";
              const stack = mapStackMembership(rec.stack);
              const viewer = asString(rec.viewer).trim();
              const reviewDecision = mapReviewDecision(rec.reviewDecision ?? rec.review_decision);
              const checksState = mapChecksState(rec.checksState ?? rec.checks_state);
              const visibility = mapVisibility(rec.visibility);
              const providerRaw = asString(rec.provider, "github").trim() || "github";
              return [
                {
                  ...(stack !== undefined ? { stack } : {}),
                  ...(viewer !== "" ? { viewer } : {}),
                  provider: SourceControlProviderKind.make(providerRaw),
                  host,
                  projectId,
                  projectTitle,
                  repository,
                  number,
                  title,
                  url,
                  author: mapPrActor(rec.author ?? rec.user),
                  headBranch: GitRefName.make(headBranch),
                  baseBranch: GitRefName.make(baseBranch),
                  state: prStateOf(asString(rec.state, "open")),
                  isDraft: rec.isDraft === true || rec.is_draft === true || rec.draft === true,
                  mergeability: mapMergeability(rec.mergeability),
                  ...(typeof (rec.rebaseRequired ?? rec.rebase_required) === "boolean"
                    ? { rebaseRequired: Boolean(rec.rebaseRequired ?? rec.rebase_required) }
                    : {}),
                  additions: asNonNegInt(rec.additions, 0),
                  deletions: asNonNegInt(rec.deletions, 0),
                  createdAt: asString(rec.createdAt ?? rec.created_at, nowIso) || nowIso,
                  updatedAt: asString(rec.updatedAt ?? rec.updated_at, nowIso) || nowIso,
                  ...(typeof (rec.observedAt ?? rec.observed_at) === "number" &&
                  Number.isFinite(rec.observedAt ?? rec.observed_at)
                    ? { observedAt: Number(rec.observedAt ?? rec.observed_at) }
                    : {}),
                  viewerReviewRequested:
                    rec.viewerReviewRequested === true || rec.viewer_review_requested === true,
                  labels: asArray(rec.labels)
                    .map(mapPrLabel)
                    .filter((l): l is PullRequestLabel => l !== null),
                  ...(reviewDecision !== undefined ? { reviewDecision } : {}),
                  ...(checksState !== undefined ? { checksState } : {}),
                  ...(visibility !== undefined ? { visibility } : {}),
                },
              ];
            });
            const errors: Array<PullRequestListProjectError> = asArray(raw.errors).flatMap(
              (item) => {
                const rec = asRecord(item);
                const message = asString(rec.message).trim();
                if (message === "") return [];
                const pidRaw = asString(rec.projectId ?? rec.project_id).trim();
                const pid = pidRaw !== "" ? ProjectId.make(pidRaw) : fallbackProjectId;
                const project = store.project(pid);
                const projectTitle =
                  asString(
                    rec.projectTitle ?? rec.project_title,
                    project?.name.trim() || project?.cwd || pid,
                  ).trim() || pid;
                return [{ projectId: pid, projectTitle, message }];
              },
            );
            return {
              viewers,
              providers,
              entries,
              errors,
              truncated: raw.truncated === true,
              nextCursors,
            };
          }),
          Effect.catch(() =>
            Effect.succeed<PullRequestListResult>({
              viewers: {},
              providers: [],
              entries: [],
              errors: [],
              truncated: false,
              nextCursors: {},
            }),
          ),
        );
    },
    [WS_METHODS.pullRequestsListStats]: (input) => {
      const first = input.refs[0];
      const cwd = first !== undefined ? store.project(first.projectId)?.cwd : undefined;
      return client
        .prListStats({
          refs: input.refs,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(first !== undefined ? { repository: first.repository } : {}),
          ...(first?.host !== undefined ? { host: first.host } : {}),
        })
        .pipe(
          Effect.map((raw) => decodePullRequestListStats(raw, input.refs)),
          Effect.catch(() => Effect.succeed({ stats: [] })),
        );
    },
    [WS_METHODS.pullRequestsFilterOptions]: (input) => {
      const projectId = input.projectId ?? input.projectIds?.[0];
      const cwd = projectId !== undefined ? store.project(projectId)?.cwd : undefined;
      return client
        .prFilterOptions({
          kind: input.kind,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(input.host !== undefined ? { host: input.host } : {}),
          ...(input.query !== undefined ? { query: input.query } : {}),
          ...(input.sigil !== undefined ? { sigil: input.sigil } : {}),
        })
        .pipe(
          Effect.map((raw) => decodePullRequestFilterOptions(raw)),
          Effect.catch(() =>
            Effect.succeed<PullRequestFilterOptions>({
              labels: [],
              authors: [],
              references: [],
              truncated: false,
            }),
          ),
        );
    },
    [WS_METHODS.pullRequestsReviewGuide]: (input) =>
      client
        .githubPrGuide(input.number, {
          projectId: input.projectId,
          repository: input.repository,
          ...(input.host ? { host: input.host } : {}),
          ...(store.project(input.projectId)?.cwd
            ? { cwd: store.project(input.projectId)?.cwd }
            : {}),
        })
        .pipe(
          Effect.map((raw): PullRequestReviewGuideResult =>
            decodePullRequestReviewGuideResult(raw, new Date(store.now()).toISOString()),
          ),
          Effect.catchIf(
            (error) => error.status === 404,
            () =>
              Effect.succeed<PullRequestReviewGuideResult>({
                guide: null,
                run: null,
                currentHeadSha: null,
              }),
          ),
          Effect.mapError(prOpError("reviewGuide")),
        ),
    [WS_METHODS.pullRequestsGenerateReviewGuide]: (input) =>
      client.githubPrGenerateGuide(input.number, withCwd(input)).pipe(
        Effect.map((raw): PullRequestReviewGuideResult =>
          decodePullRequestReviewGuideResult(raw, new Date(store.now()).toISOString()),
        ),
        Effect.mapError(prOpError("generateReviewGuide")),
      ),
    [WS_METHODS.pullRequestsArtifacts]: (input) =>
      client
        .githubPrArtifacts(input.number, {
          projectId: input.projectId,
          repository: input.repository,
          page: input.page,
          ...(input.host ? { host: input.host } : {}),
          ...(input.headSha ? { headSha: input.headSha } : {}),
          ...(store.project(input.projectId)?.cwd
            ? { cwd: store.project(input.projectId)?.cwd }
            : {}),
        })
        .pipe(
          Effect.map((raw): PullRequestArtifacts =>
            decodePullRequestArtifacts(raw, input.headSha),
          ),
          Effect.mapError(prOpError("artifacts")),
        ),

    // ---- routing & stack ----
    [WS_METHODS.pullRequestsRouting]: (input) =>
      Effect.sync(() => {
        const project = store.project(input.projectId);
        const identity = store.projectIdentity(input.projectId);
        const host = input.host ?? (identity?.host || "github.com");
        return {
          accountId: "github",
          host,
          provider: GITHUB_PROVIDER,
          viewer: resolveViewer(host),
          projectTitle: project?.name.trim() || project?.cwd || input.projectId,
          workspaceRoot: project?.cwd || ".",
        };
      }),
    [WS_METHODS.pullRequestsRoutingIdentity]: (input) =>
      Effect.sync(() => ({
        accountId: "github",
        host: input.host,
        provider: GITHUB_PROVIDER,
        viewer: resolveViewer(input.host),
      })),
    [WS_METHODS.pullRequestsStack]: (input) =>
      client
        .githubPrStack(input.number, {
          projectId: input.projectId,
          repository: input.repository,
          ...(input.host ? { host: input.host } : {}),
          ...(store.project(input.projectId)?.cwd
            ? { cwd: store.project(input.projectId)?.cwd }
            : {}),
        })
        .pipe(
          Effect.map((raw): PullRequestStack | null =>
            decodePullRequestStack(raw, {
              ...(input.host !== undefined ? { host: input.host } : {}),
              repository: input.repository,
              number: input.number,
            }),
          ),
          Effect.mapError(prOpError("stack")),
        ),

    // ---- reads ----
    [WS_METHODS.pullRequestsSummary]: (input) =>
      fetchPrView(input).pipe(
        Effect.flatMap((view) =>
          view?.summary != null
            ? Effect.succeed(view.summary as PullRequestSummary)
            : client.prSummary(withCwd(input)).pipe(
                Effect.flatMap(({ summary }) =>
                  summary == null
                    ? Effect.fail(prOpError("summary")({ message: "Pull request summary unavailable." }))
                    : Effect.succeed(summary as PullRequestSummary),
                ),
              ),
        ),
        Effect.mapError((error) =>
          error._tag === "PullRequestOperationError" ? error : prOpError("summary")(error),
        ),
      ),
    [WS_METHODS.pullRequestsDetail]: (input) =>
      fetchPrView(input).pipe(
        Effect.flatMap((view) =>
          view?.detail != null
            ? Effect.succeed(view.detail as PullRequestDetail)
            : client.prDetail(withCwd(input)).pipe(
                Effect.flatMap(({ detail }) =>
                  detail == null
                    ? Effect.fail(prOpError("detail")({ message: "Pull request detail unavailable." }))
                    : Effect.succeed(detail as PullRequestDetail),
                ),
              ),
        ),
        Effect.mapError((error) =>
          error._tag === "PullRequestOperationError" ? error : prOpError("detail")(error),
        ),
      ),
    [WS_METHODS.pullRequestsPreview]: (input) =>
      fetchPrView(input).pipe(
        Effect.flatMap((view) =>
          view?.preview != null
            ? Effect.succeed(view.preview as PullRequestPreview)
            : client.prPreview(withCwd(input)).pipe(
                Effect.flatMap(({ preview }) =>
                  preview == null
                    ? Effect.fail(prOpError("preview")({ message: "Pull request preview unavailable." }))
                    : Effect.succeed(preview as PullRequestPreview),
                ),
              ),
        ),
        Effect.mapError((error) =>
          error._tag === "PullRequestOperationError" ? error : prOpError("preview")(error),
        ),
      ),
    [WS_METHODS.pullRequestsChecks]: (input) => {
      const pushed = store.prChecks(input.host, input.repository, input.number);
      if (pushed !== undefined) {
        return Effect.succeed(pushed as PullRequestChecks | null);
      }
      return fetchPrView(input).pipe(
        Effect.flatMap((view) =>
          view?.checks !== undefined
            ? Effect.succeed((view.checks ?? null) as PullRequestChecks | null)
            : client.prChecks(withCwd(input)).pipe(
                Effect.map(({ checks }) => (checks ?? null) as PullRequestChecks | null),
              ),
        ),
        Effect.mapError(prOpError("checks")),
      );
    },
    [WS_METHODS.pullRequestsActivity]: (input) =>
      fetchPrView(input).pipe(
        Effect.flatMap((view) =>
          view?.activity != null
            ? Effect.succeed(view.activity as PullRequestActivity)
            : client.prActivity(withCwd(input)).pipe(
                Effect.flatMap(({ activity }) =>
                  activity == null
                    ? Effect.fail(prOpError("activity")({ message: "Pull request activity unavailable." }))
                    : Effect.succeed(activity as PullRequestActivity),
                ),
              ),
        ),
        Effect.mapError((error) =>
          error._tag === "PullRequestOperationError" ? error : prOpError("activity")(error),
        ),
      ),
    [WS_METHODS.pullRequestsThreadComments]: (input) =>
      client.prThreadComments(withCwd(input)).pipe(
        Effect.map(
          ({ result }) =>
            (result ?? { comments: [], nextCursor: null }) as PullRequestThreadCommentsResult,
        ),
        Effect.mapError(prOpError("threadComments")),
      ),
    [WS_METHODS.pullRequestsDiffFileContents]: (input) =>
      client.prDiffFileContents(withCwd(input)).pipe(
        Effect.map(({ old_contents, new_contents }) => ({
          oldContents: old_contents,
          newContents: new_contents,
        })),
        Effect.mapError(prOpError("diffFileContents")),
      ),
    [WS_METHODS.pullRequestsFilesViewed]: (input) =>
      fetchPrView(input).pipe(
        Effect.flatMap((view) =>
          view?.files_viewed != null
            ? Effect.succeed(mapFilesViewed(view.files_viewed, view.files_viewed_truncated ?? false))
            : client
                .prFilesViewed(withCwd(input))
                .pipe(Effect.map(({ files, truncated }) => mapFilesViewed(files, truncated))),
        ),
        Effect.mapError(prOpError("filesViewed")),
      ),
    [WS_METHODS.pullRequestsChangeBreakdown]: (input) =>
      client.prChangeBreakdown(withCwd(input)).pipe(
        Effect.map(({ breakdown }) => (breakdown ?? null) as PullRequestChangeBreakdown),
        Effect.mapError(prOpError("changeBreakdown")),
      ),
    [WS_METHODS.pullRequestsReviewerCandidates]: (input) =>
      client.prReviewerCandidates(withCwd(input)).pipe(
        Effect.map(({ candidates, truncated }) => ({
          candidates: candidates as ReadonlyArray<PullRequestReviewerCandidate>,
          truncated,
        })),
        Effect.mapError(prOpError("reviewerCandidates")),
      ),
    [WS_METHODS.pullRequestsLabelCandidates]: (input) =>
      client.prLabelCandidates(withCwd(input)).pipe(
        Effect.map(({ candidates, truncated }) => ({
          candidates: candidates as ReadonlyArray<PullRequestLabelCandidate>,
          truncated,
        })),
        Effect.mapError(prOpError("labelCandidates")),
      ),
    [WS_METHODS.pullRequestsLinkedThreads]: (input) =>
      client.prLinkedThreads(withCwd(input)).pipe(
        Effect.map(({ thread_ids }) => {
          const ids = new Set<string>(thread_ids);
          // Also include any locally known threads linked to this PR.
          for (const row of store.threads()) {
            const links = store.threadPullRequests(row.id);
            if (
              links.some(
                (link) => link.repository === input.repository && link.number === input.number,
              )
            ) {
              ids.add(row.id);
            }
          }
          return {
            threads: [...ids].flatMap((id) => {
              const row = store.thread(id);
              if (row === undefined) return [];
              return [
                {
                  id: ThreadId.make(row.id),
                  projectId: projectIdOf(store.projectOf(row)),
                  title: row.title.trim() || "New thread",
                  archivedAt: row.archived
                    ? DateTime.formatIso(DateTime.makeUnsafe(row.updated_at))
                    : null,
                  settled: row.settled,
                },
              ];
            }),
          };
        }),
        Effect.mapError(prOpError("linkedThreads")),
      ),

    // ---- mutations ----
    [WS_METHODS.pullRequestsSetFilesViewed]: (input) =>
      client.prSetFilesViewed(withCwd(input)).pipe(
        Effect.asVoid,
        Effect.mapError(prOpError("setFilesViewed")),
      ),
    [WS_METHODS.pullRequestsRunAction]: (input) =>
      client.prAction(withCwd(input)).pipe(
        Effect.map(({ summary }) =>
          input.replyWithSummary === true && summary != null
            ? (summary as PullRequestSummary)
            : undefined,
        ),
        Effect.mapError(prOpError("runAction")),
      ),
    [WS_METHODS.pullRequestsUpdate]: (input) =>
      client.prUpdate(withCwd(input)).pipe(Effect.asVoid, Effect.mapError(prOpError("update"))),
    [WS_METHODS.pullRequestsComment]: (input) =>
      client.prComment(withCwd(input)).pipe(Effect.asVoid, Effect.mapError(prOpError("comment"))),
    [WS_METHODS.pullRequestsUpdateComment]: (input) =>
      client
        .prUpdateComment(withCwd(input))
        .pipe(Effect.asVoid, Effect.mapError(prOpError("updateComment"))),
    [WS_METHODS.pullRequestsSubmitReview]: (input) =>
      client
        .prSubmitReview(withCwd(input))
        .pipe(Effect.asVoid, Effect.mapError(prOpError("submitReview"))),
    [WS_METHODS.pullRequestsReplyToThread]: (input) =>
      client
        .prReply(withCwd(input))
        .pipe(Effect.asVoid, Effect.mapError(prOpError("replyToThread"))),
    [WS_METHODS.pullRequestsSetThreadResolution]: (input) =>
      client
        .prResolve(withCwd(input))
        .pipe(Effect.asVoid, Effect.mapError(prOpError("setThreadResolution"))),
    [WS_METHODS.pullRequestsSetReaction]: (input) =>
      client
        .prReaction(withCwd(input))
        .pipe(Effect.asVoid, Effect.mapError(prOpError("setReaction"))),
    [WS_METHODS.pullRequestsRequestReviewers]: (input) =>
      client
        .prRequestReviewers(withCwd(input))
        .pipe(Effect.asVoid, Effect.mapError(prOpError("requestReviewers"))),
    [WS_METHODS.pullRequestsSetLabels]: (input) =>
      client
        .prSetLabels(withCwd(input))
        .pipe(Effect.asVoid, Effect.mapError(prOpError("setLabels"))),
    [WS_METHODS.pullRequestsInvalidate]: (input) => {
      invalidatePrViewCache();
      return client
        .prInvalidate(input.reference === undefined ? input : { ...input, reference: withCwd(input.reference) })
        .pipe(Effect.asVoid, Effect.mapError(prOpError("invalidate")));
    },
    [WS_METHODS.pullRequestsReportState]: (input) =>
      client
        .prReportState({
          state: input.state,
          reference: withCwd(input.reference),
          ...(input.isDraft !== undefined ? { isDraft: input.isDraft } : {}),
        })
        .pipe(
          Effect.asVoid,
          Effect.catch(() => Effect.void),
        ),

    // ---- live refresh streams ----
    [WS_METHODS.pullRequestsSubscribeRefreshes]: (input) =>
      listening<PullRequestRefreshSignal>((emit) => {
        const scoped = input.scoped === true;
        const REFRESH_COALESCE_MS = 50;
        const timers = new Map<string, ReturnType<typeof setTimeout>>();
        const stop = store.listenEvents((event) => {
          if (event.event !== "pull_request_refreshed" && event.event !== "pr_checks_updated") return;
          const host = event.data.host.trim() || "github.com";
          const repository = event.data.repository.trim();
          const number = event.data.number;
          const kind = event.event === "pr_checks_updated" ? "checks-rerun" : event.data.kind;
          const key = scoped ? `${host.toLowerCase()}:${repository.toLowerCase()}:${number}` : "*";
          const existing = timers.get(key);
          if (existing !== undefined) clearTimeout(existing);
          timers.set(
            key,
            setTimeout(() => {
              timers.delete(key);
              refreshRevision += 1;
              if (!scoped) {
                emit(refreshRevision);
                return;
              }
              const matchingProjects = store
                .projects()
                .filter((project) => {
                  const id = store.projectIdentity(project.id);
                  return (
                    id !== undefined &&
                    `${id.owner}/${id.name}`.toLowerCase() === repository.toLowerCase()
                  );
                })
                .map((project) => ProjectId.make(project.id));
              const projectId = matchingProjects[0];
              emit({
                revision: refreshRevision,
                streamId: store.epoch || "falq",
                reason:
                  kind === "invalidate"
                    ? "invalidate"
                    : kind === "checks-rerun"
                      ? "checks-rerun"
                      : "mutation",
                scope: {
                  ...(projectId === undefined ? {} : { projectId }),
                  ...(matchingProjects.length > 0 ? { projectIds: matchingProjects } : {}),
                  ...(repository !== "" ? { repositories: [{ host, repository }] } : {}),
                  ...(projectId !== undefined && repository !== "" && number > 0
                    ? {
                        reference: {
                          projectId,
                          host,
                          repository,
                          number,
                        },
                      }
                    : {}),
                },
              });
            }, REFRESH_COALESCE_MS),
          );
        });
        return () => {
          for (const timer of timers.values()) clearTimeout(timer);
          timers.clear();
          stop();
        };
      }),
    [WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes]: () =>
      listening<number>((emit) =>
        store.listenEvents((event) => {
          if (
            event.event === "pull_request_refreshed" ||
            (event.event === "thread_updated" && event.data.pull_requests !== undefined)
          ) {
            linkedRefreshRevision += 1;
            emit(linkedRefreshRevision);
          }
        }),
      ),

    // ---- git PR helpers & source control discovery ----
    [WS_METHODS.gitResolvePullRequest]: Effect.fnUntraced(function* (input) {
      const reply = yield* client.gitPrResolve({ cwd: input.cwd, reference: input.reference });
      if (reply.pull_request == null) {
        return yield* falqRejection(reply.error || "Could not resolve pull request.");
      }
      return {
        pullRequest: mapResolvedPr(reply.pull_request),
      } satisfies GitResolvePullRequestResult;
    }),
    [WS_METHODS.gitPreparePullRequestThread]: Effect.fnUntraced(function* (input) {
      const reply = yield* client.gitPrPrepareThread({
        cwd: input.cwd,
        reference: input.reference,
        mode: input.mode,
      });
      if (reply.pull_request == null) {
        return yield* falqRejection(reply.error || "Could not prepare pull request thread.");
      }
      const worktreePath = reply.worktree_path.trim() === "" ? null : reply.worktree_path.trim();
      const branch = reply.branch.trim() || reply.pull_request.head_ref || "HEAD";
      store.setBranch(worktreePath ?? input.cwd, branch);
      return {
        pullRequest: mapResolvedPr(reply.pull_request),
        branch,
        worktreePath,
        isOnPullRequestHead: true,
      } satisfies GitPreparePullRequestThreadResult;
    }),
    [WS_METHODS.serverDiscoverSourceControl]: () =>
      client.discoverSourceControl.pipe(
        Effect.map(({ providers }): SourceControlDiscoveryResult => {
          const parsed = providers.flatMap((raw) => {
            if (typeof raw !== "object" || raw === null) return [];
            const item = raw as Record<string, unknown>;
            const kind = typeof item.kind === "string" ? item.kind : "github";
            const status = item.status === "missing" ? ("missing" as const) : ("available" as const);
            const authObj =
              typeof item.auth === "object" && item.auth !== null
                ? (item.auth as Record<string, unknown>)
                : {};
            const authStatus: "authenticated" | "unauthenticated" | "unknown" =
              authObj.status === "authenticated"
                ? "authenticated"
                : authObj.status === "unauthenticated"
                  ? "unauthenticated"
                  : "unknown";
            const account =
              typeof authObj.account === "string" && authObj.account.trim() !== ""
                ? authObj.account.trim()
                : null;
            const authHost =
              typeof authObj.host === "string" && authObj.host.trim() !== ""
                ? authObj.host.trim()
                : null;
            if (authStatus === "authenticated" && account !== null) {
              const normalizedHost = (authHost ?? "github.com").toLowerCase();
              discoveredViewers.set(normalizedHost, account);
              if (defaultViewer === null) defaultViewer = account;
            }
            return [
              {
                kind: SourceControlProviderKind.make(kind),
                label: typeof item.label === "string" && item.label.trim() !== "" ? item.label : "GitHub",
                ...(typeof item.executable === "string" && item.executable.trim() !== ""
                  ? { executable: item.executable }
                  : {}),
                status,
                version:
                  typeof item.version === "string" && item.version.trim() !== ""
                    ? Option.some(item.version)
                    : Option.none(),
                installHint: (() => {
                  const hint =
                    typeof item.install_hint === "string" && item.install_hint.trim() !== ""
                      ? item.install_hint
                      : typeof item.installHint === "string" && item.installHint.trim() !== ""
                        ? item.installHint
                        : "";
                  return hint !== "" ? hint : "Install GitHub CLI (gh) and run `gh auth login`.";
                })(),
                detail:
                  typeof item.detail === "string" && item.detail.trim() !== ""
                    ? Option.some(item.detail)
                    : Option.none(),
                auth: {
                  status: authStatus,
                  account: account !== null ? Option.some(account) : Option.none(),
                  host: authHost !== null ? Option.some(authHost) : Option.none(),
                  detail:
                    typeof authObj.detail === "string" && authObj.detail.trim() !== ""
                      ? Option.some(authObj.detail)
                      : Option.none(),
                },
              },
            ];
          });
          return {
            versionControlSystems: [
              {
                kind: "git",
                implemented: true,
                label: "Git",
                executable: "git",
                status: "available",
                version: Option.none(),
                installHint: "Install Git.",
                detail: Option.none(),
              },
            ],
            sourceControlProviders: parsed,
          };
        }),
        Effect.catchTag("FalqUnsupportedError", () =>
          Effect.succeed<SourceControlDiscoveryResult>({
            versionControlSystems: [
              {
                kind: "git",
                implemented: true,
                label: "Git",
                executable: "git",
                status: "available",
                version: Option.none(),
                installHint: "Install Git.",
                detail: Option.none(),
              },
            ],
            sourceControlProviders: [],
          }),
        ),
      ),
  };
}
