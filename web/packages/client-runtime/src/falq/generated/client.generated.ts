// AUTO-GENERATED from `./bin/falq openapi` (Blood @derive(http.Api) contracts).
// DO NOT EDIT BY HAND — regenerate with `node scripts/gen_ts_sdk.mjs`.
import type { FalqRouteMethod } from "./routes.generated.ts";

export type FalqRouteQueryValue = string | number | boolean | undefined;
export type FalqRouteQuery = Readonly<Record<string, FalqRouteQueryValue>>;

export interface GeneratedFalqRequestOptions {
  readonly query?: FalqRouteQuery;
  readonly json?: unknown;
  readonly body?: BodyInit;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface GeneratedFalqTransport {
  request<T = unknown>(
    method: FalqRouteMethod,
    path: string,
    opts?: GeneratedFalqRequestOptions,
  ): Promise<T>;
}

export interface FalqRoutesByMethod {
  readonly DELETE:
    | "/api/v1/acp-registry/providers/{id}"
    | "/api/v1/auth/session"
    | "/api/v1/blobs/{id}"
    | "/api/v1/docs/{id}"
    | "/api/v1/ext/plugins/{id}/tables/{table}/rows/{row_id}"
    | "/api/v1/extensions/{id}"
    | "/api/v1/extensions/{id}/errors"
    | "/api/v1/extensions/{id}/http"
    | "/api/v1/extensions/{id}/http/*rest"
    | "/api/v1/extensions/{id}/kv/{key}"
    | "/api/v1/extensions/{id}/marks/{kind}/{entity}/{name}"
    | "/api/v1/guest-shares/{share_id}"
    | "/api/v1/harnesses/{id}"
    | "/api/v1/harnesses/{id}/sessions/{session_id}"
    | "/api/v1/home-widgets/{id}"
    | "/api/v1/live/views/{id}"
    | "/api/v1/mcp/servers/{name}"
    | "/api/v1/plugins/{id}"
    | "/api/v1/plugins/catalogs/{id}"
    | "/api/v1/preview/sessions/{id}"
    | "/api/v1/projects/{id}"
    | "/api/v1/providers/install/{id}"
    | "/api/v1/push/{device_id}"
    | "/api/v1/review/annotations/{id}"
    | "/api/v1/routines/{id}"
    | "/api/v1/terminals/{id}"
    | "/api/v1/threads/{id}"
    | "/api/v1/threads/{id}/btw/{topic_id}"
    | "/api/v1/threads/{id}/guest-share"
    | "/api/v1/threads/{id}/guest-share/{share_id}"
    | "/api/v1/threads/{id}/queue/{queue_id}"
    | "/api/v1/vault/{key}"
    | "/api/v1/webhooks/{id}"
    | "/api/v1/workflows/{id}"
    | "/api/v1/workflows/definitions/{name}";
  readonly GET:
    | "/api/v1/acp-registry"
    | "/api/v1/acp-registry/providers"
    | "/api/v1/blobs/{id}"
    | "/api/v1/blobs/{id}/raw"
    | "/api/v1/bootstrap"
    | "/api/v1/checkpoints/{turn_id}/diff"
    | "/api/v1/commands"
    | "/api/v1/devices"
    | "/api/v1/devices/{id}/detail"
    | "/api/v1/diagnostics/hangs"
    | "/api/v1/docs"
    | "/api/v1/docs/{id}"
    | "/api/v1/docs/{id}/revisions"
    | "/api/v1/documents/search"
    | "/api/v1/durable/tasks"
    | "/api/v1/events/stream"
    | "/api/v1/ext/modules"
    | "/api/v1/ext/plugins/{id}/preferences"
    | "/api/v1/ext/plugins/{id}/tables/{table}"
    | "/api/v1/ext/plugins/host/health"
    | "/api/v1/ext/sources"
    | "/api/v1/ext/sources/{id}/docs"
    | "/api/v1/extensions"
    | "/api/v1/extensions/{id}/http"
    | "/api/v1/extensions/{id}/http/*rest"
    | "/api/v1/extensions/{id}/kv"
    | "/api/v1/extensions/{id}/kv/{key}"
    | "/api/v1/extensions/{id}/local-sync"
    | "/api/v1/extensions/{id}/marks/{kind}/{entity}"
    | "/api/v1/extensions/{id}/panel"
    | "/api/v1/extensions/{id}/ui"
    | "/api/v1/extensions/docs"
    | "/api/v1/extensions/errors"
    | "/api/v1/extensions/services"
    | "/api/v1/fs/browse"
    | "/api/v1/github/issues"
    | "/api/v1/github/issues/{number}"
    | "/api/v1/github/issues/{number}/comments"
    | "/api/v1/github/issues/{number}/threads"
    | "/api/v1/github/issues/candidates"
    | "/api/v1/github/issues/templates"
    | "/api/v1/github/prs/{number}/artifacts"
    | "/api/v1/github/prs/{number}/guide"
    | "/api/v1/github/prs/{number}/stack"
    | "/api/v1/github/repos/lookup"
    | "/api/v1/github/repos/star"
    | "/api/v1/guest-shares"
    | "/api/v1/guest/{token}"
    | "/api/v1/guest/{token}/html"
    | "/api/v1/harnesses"
    | "/api/v1/harnesses/{id}/sessions"
    | "/api/v1/harnesses/catalog"
    | "/api/v1/harnesses/status"
    | "/api/v1/health"
    | "/api/v1/hibernation/policy"
    | "/api/v1/home-widgets"
    | "/api/v1/hosts/boundary"
    | "/api/v1/live/catchup"
    | "/api/v1/live/stats"
    | "/api/v1/local-servers"
    | "/api/v1/logs"
    | "/api/v1/machines"
    | "/api/v1/machines/{id}/harnesses"
    | "/api/v1/mcp/{server}/oauth/callback"
    | "/api/v1/mcp/discovered"
    | "/api/v1/mcp/gateway"
    | "/api/v1/mcp/icons"
    | "/api/v1/mcp/prompts"
    | "/api/v1/mcp/resources"
    | "/api/v1/mcp/tools"
    | "/api/v1/memory/core"
    | "/api/v1/memory/daily/{day}"
    | "/api/v1/metrics"
    | "/api/v1/mobile/latest"
    | "/api/v1/models"
    | "/api/v1/peer-links"
    | "/api/v1/peer-links/{peer_id}/threads/{thread_id}/history"
    | "/api/v1/peer-links/{peer_id}/threads/{thread_id}/items/{item_id}"
    | "/api/v1/phone/rpc/poll"
    | "/api/v1/plugins"
    | "/api/v1/plugins/catalogs"
    | "/api/v1/presence"
    | "/api/v1/preview/sessions"
    | "/api/v1/projects"
    | "/api/v1/projects/{id}/workspace/file"
    | "/api/v1/projects/{id}/workspace/file-lines"
    | "/api/v1/projects/{id}/workspace/ignored-files"
    | "/api/v1/projects/{id}/workspace/markdown-chunks"
    | "/api/v1/projects/{id}/workspace/markdown-outline"
    | "/api/v1/projects/{id}/workspace/metadata"
    | "/api/v1/projects/{id}/workspace/preview/archive"
    | "/api/v1/projects/{id}/workspace/preview/archive-entry"
    | "/api/v1/projects/{id}/workspace/preview/binary-info"
    | "/api/v1/projects/{id}/workspace/preview/csv"
    | "/api/v1/projects/{id}/workspace/preview/document"
    | "/api/v1/projects/{id}/workspace/preview/parquet"
    | "/api/v1/projects/{id}/workspace/preview/pdf/meta"
    | "/api/v1/projects/{id}/workspace/preview/pdf/page/{n}"
    | "/api/v1/projects/{id}/workspace/preview/thumbnail"
    | "/api/v1/projects/{id}/workspace/symbols"
    | "/api/v1/projects/directory-status"
    | "/api/v1/providers/usage-limits"
    | "/api/v1/push/devices"
    | "/api/v1/review/annotations"
    | "/api/v1/review/attribution"
    | "/api/v1/routines"
    | "/api/v1/search/sessions"
    | "/api/v1/secrets/check"
    | "/api/v1/server/probe"
    | "/api/v1/server/processes/history"
    | "/api/v1/server/runtime-mode-limits"
    | "/api/v1/server/wrapped-history"
    | "/api/v1/settings"
    | "/api/v1/settings/schema"
    | "/api/v1/source-control/github/access"
    | "/api/v1/stats"
    | "/api/v1/storage/cleanup"
    | "/api/v1/storage/stats"
    | "/api/v1/subagents"
    | "/api/v1/system/pressure"
    | "/api/v1/terminals"
    | "/api/v1/terminals/{id}/screen"
    | "/api/v1/theme"
    | "/api/v1/threads"
    | "/api/v1/threads/{id}"
    | "/api/v1/threads/{id}/btw"
    | "/api/v1/threads/{id}/context"
    | "/api/v1/threads/{id}/diff"
    | "/api/v1/threads/{id}/export"
    | "/api/v1/threads/{id}/family"
    | "/api/v1/threads/{id}/guest-shares"
    | "/api/v1/threads/{id}/history"
    | "/api/v1/threads/{id}/limit-recovery"
    | "/api/v1/threads/{id}/queue"
    | "/api/v1/threads/{id}/session"
    | "/api/v1/threads/{id}/side-chats"
    | "/api/v1/threads/{id}/snapshot"
    | "/api/v1/threads/{id}/stream"
    | "/api/v1/threads/{id}/timeline"
    | "/api/v1/threads/{id}/todos"
    | "/api/v1/threads/{id}/turns/{turn_id}/work"
    | "/api/v1/threads/{id}/usage"
    | "/api/v1/traces"
    | "/api/v1/triage"
    | "/api/v1/tunnel/ws"
    | "/api/v1/turns/pending"
    | "/api/v1/usage"
    | "/api/v1/webhooks"
    | "/api/v1/webhooks/{id}/deliveries"
    | "/api/v1/webhooks/deliveries/{delivery_id}"
    | "/api/v1/workflows"
    | "/api/v1/workflows/{id}"
    | "/api/v1/workflows/about"
    | "/api/v1/workflows/counts"
    | "/api/v1/workflows/definitions"
    | "/api/v1/workflows/definitions/{name}"
    | "/api/v1/workspace/entries"
    | "/api/v1/workspace/file"
    | "/api/v1/workspace/grep"
    | "/api/v1/workspace/raw"
    | "/api/v1/workspace/search"
    | "/api/v1/worktrees"
    | "/api/v1/worktrees/checkpoints"
    | "/api/v1/worktrees/config"
    | "/api/v1/worktrees/ports"
    | "/api/v1/worktrees/preserved-branches"
    | "/app/{id}"
    | "/app/{id}/manifest.webmanifest"
    | "/extensions/ui/{id}/{hash}/{file}"
    | "/metrics"
    | "/openapi.json"
    | "/ws"
    | "/ws/terminals/{id}";
  readonly PATCH:
    | "/api/v1/ext/plugins/{id}/preferences"
    | "/api/v1/extensions/{id}/http"
    | "/api/v1/extensions/{id}/http/*rest"
    | "/api/v1/github/issues/{number}"
    | "/api/v1/mcp/servers/{name}"
    | "/api/v1/preview/sessions/{id}"
    | "/api/v1/projects/{id}"
    | "/api/v1/review/annotations/{id}"
    | "/api/v1/settings"
    | "/api/v1/threads/{id}"
    | "/api/v1/threads/{id}/queue/{queue_id}";
  readonly POST:
    | "/api/observability/v1/traces"
    | "/api/pull-requests/diff"
    | "/api/v1/acp-registry/install"
    | "/api/v1/acp-registry/providers"
    | "/api/v1/acp-registry/providers/{id}/accept-url-auth"
    | "/api/v1/acp-registry/providers/{id}/logout"
    | "/api/v1/auth/session"
    | "/api/v1/blobs"
    | "/api/v1/blobs/raw"
    | "/api/v1/checkpoints"
    | "/api/v1/checkpoints/{turn_id}/undo"
    | "/api/v1/commands/{id}"
    | "/api/v1/config/reload"
    | "/api/v1/devices/{id}/action"
    | "/api/v1/devices/{id}/close"
    | "/api/v1/devices/{id}/open"
    | "/api/v1/devices/{id}/shutdown"
    | "/api/v1/devices/configure"
    | "/api/v1/devices/test-host"
    | "/api/v1/diagnostics/hangs/record"
    | "/api/v1/diff"
    | "/api/v1/docs"
    | "/api/v1/durable/tasks"
    | "/api/v1/durable/tasks/{id}/signal"
    | "/api/v1/durable/tasks/tick"
    | "/api/v1/ext/codemode/lua"
    | "/api/v1/ext/modules/{id}/toggle"
    | "/api/v1/ext/plugins/{id}/action/{action}"
    | "/api/v1/ext/plugins/{id}/hot-reload"
    | "/api/v1/ext/plugins/{id}/schema"
    | "/api/v1/ext/plugins/{id}/tables/{table}/rows"
    | "/api/v1/ext/sources/{id}/update"
    | "/api/v1/ext/sources/install"
    | "/api/v1/extensions/{id}/call/{op}"
    | "/api/v1/extensions/{id}/core/{service}"
    | "/api/v1/extensions/{id}/db"
    | "/api/v1/extensions/{id}/disable"
    | "/api/v1/extensions/{id}/enable"
    | "/api/v1/extensions/{id}/http"
    | "/api/v1/extensions/{id}/http/*rest"
    | "/api/v1/extensions/{id}/local-sync"
    | "/api/v1/extensions/{id}/panel/action"
    | "/api/v1/extensions/{id}/panel/check"
    | "/api/v1/extensions/{id}/reset"
    | "/api/v1/extensions/{id}/rpc"
    | "/api/v1/extensions/{id}/toggle"
    | "/api/v1/extensions/{id}/ui/action"
    | "/api/v1/extensions/apply"
    | "/api/v1/extensions/errors"
    | "/api/v1/extensions/install"
    | "/api/v1/extensions/services/use"
    | "/api/v1/git/branch-commits"
    | "/api/v1/git/branch/create"
    | "/api/v1/git/branches"
    | "/api/v1/git/checkout"
    | "/api/v1/git/commit"
    | "/api/v1/git/diff"
    | "/api/v1/git/diff-file-contents"
    | "/api/v1/git/file-at-ref"
    | "/api/v1/git/init"
    | "/api/v1/git/log"
    | "/api/v1/git/pr/{op}"
    | "/api/v1/git/pull"
    | "/api/v1/git/push"
    | "/api/v1/git/refs"
    | "/api/v1/git/stage"
    | "/api/v1/git/status"
    | "/api/v1/git/unstage"
    | "/api/v1/git/upstream"
    | "/api/v1/git/worktree/create"
    | "/api/v1/git/worktree/remove"
    | "/api/v1/git/worktrees"
    | "/api/v1/github/issues"
    | "/api/v1/github/issues/{number}/comments"
    | "/api/v1/github/issues/{number}/reactions"
    | "/api/v1/github/issues/summaries"
    | "/api/v1/github/prs/{number}/guide"
    | "/api/v1/github/repos/publish"
    | "/api/v1/github/repos/star"
    | "/api/v1/guest/{token}/messages"
    | "/api/v1/harnesses"
    | "/api/v1/harnesses/{id}/probe"
    | "/api/v1/harnesses/{id}/sessions"
    | "/api/v1/hibernation/policy"
    | "/api/v1/hibernation/sweep"
    | "/api/v1/home-widgets"
    | "/api/v1/hooks/dispatch"
    | "/api/v1/hosts/boundary/check"
    | "/api/v1/live/views"
    | "/api/v1/local-servers/stop"
    | "/api/v1/machines"
    | "/api/v1/machines/{id}/fs/entries"
    | "/api/v1/machines/{id}/git/worktree"
    | "/api/v1/machines/token"
    | "/api/v1/markdown/render"
    | "/api/v1/markdown/render-batch"
    | "/api/v1/mcp/{server}/oauth/complete"
    | "/api/v1/mcp/{server}/oauth/start"
    | "/api/v1/mcp/prompts/get"
    | "/api/v1/mcp/resources/read"
    | "/api/v1/mcp/search"
    | "/api/v1/mcp/servers/{name}/restart"
    | "/api/v1/mcp/tools"
    | "/api/v1/mcp/tools/call"
    | "/api/v1/memory/archive"
    | "/api/v1/memory/core"
    | "/api/v1/memory/daily"
    | "/api/v1/memory/search"
    | "/api/v1/mermaid/render"
    | "/api/v1/models/refresh"
    | "/api/v1/pairing"
    | "/api/v1/pairing/redeem"
    | "/api/v1/peer-links/link"
    | "/api/v1/peer-links/pair-client"
    | "/api/v1/peer-links/pair-link"
    | "/api/v1/peer-links/unlink"
    | "/api/v1/phone/capabilities"
    | "/api/v1/phone/rpc/reply"
    | "/api/v1/plugins"
    | "/api/v1/plugins/{id}/vault/get"
    | "/api/v1/plugins/{id}/vault/set"
    | "/api/v1/plugins/catalogs"
    | "/api/v1/plugins/catalogs/install"
    | "/api/v1/plugins/catalogs/refresh"
    | "/api/v1/presence"
    | "/api/v1/preview/profiles/clear"
    | "/api/v1/preview/sessions"
    | "/api/v1/preview/sessions/{id}/action"
    | "/api/v1/preview/status"
    | "/api/v1/projects"
    | "/api/v1/projects/{id}/workspace/metadata/batch"
    | "/api/v1/projects/{id}/workspace/syntax"
    | "/api/v1/projects/clone"
    | "/api/v1/projects/clone/{id}/cancel"
    | "/api/v1/projects/create-new"
    | "/api/v1/projects/ensure-scratch"
    | "/api/v1/projects/from-thread"
    | "/api/v1/projects/multi-repo/scan"
    | "/api/v1/projects/multi-repo/task-folder"
    | "/api/v1/projects/recover-directory"
    | "/api/v1/providers/auth/cancel"
    | "/api/v1/providers/auth/complete"
    | "/api/v1/providers/auth/logout"
    | "/api/v1/providers/auth/respond"
    | "/api/v1/providers/auth/start"
    | "/api/v1/providers/install/cancel"
    | "/api/v1/providers/usage-limits/ingest"
    | "/api/v1/providers/usage-limits/refresh"
    | "/api/v1/pull-requests/{op}"
    | "/api/v1/pull-requests/view"
    | "/api/v1/push/register"
    | "/api/v1/review/annotations"
    | "/api/v1/review/annotations/reanchor"
    | "/api/v1/review/annotations/send-batch"
    | "/api/v1/review/attribution"
    | "/api/v1/routines"
    | "/api/v1/routines/{id}/run"
    | "/api/v1/server/client-error"
    | "/api/v1/server/otlp/check"
    | "/api/v1/server/processes/signal"
    | "/api/v1/server/telemetry-tier"
    | "/api/v1/shell/open-in-editor"
    | "/api/v1/source-control/discover"
    | "/api/v1/source-control/github/signin/cancel"
    | "/api/v1/source-control/github/signin/start"
    | "/api/v1/source-control/github/signin/wait"
    | "/api/v1/storage/cleanup"
    | "/api/v1/storage/reclaim"
    | "/api/v1/subagents/{id}/cancel"
    | "/api/v1/subagents/delegate"
    | "/api/v1/terminals/{id}/clear"
    | "/api/v1/terminals/{id}/exec"
    | "/api/v1/terminals/{id}/resize"
    | "/api/v1/terminals/open"
    | "/api/v1/terminals/pty"
    | "/api/v1/theme"
    | "/api/v1/theme/derive"
    | "/api/v1/threads"
    | "/api/v1/threads/{id}/abort"
    | "/api/v1/threads/{id}/answer"
    | "/api/v1/threads/{id}/auto-settle"
    | "/api/v1/threads/{id}/btw"
    | "/api/v1/threads/{id}/compact"
    | "/api/v1/threads/{id}/compaction/override"
    | "/api/v1/threads/{id}/confirm"
    | "/api/v1/threads/{id}/feedback-answer"
    | "/api/v1/threads/{id}/force-stop"
    | "/api/v1/threads/{id}/fork"
    | "/api/v1/threads/{id}/guest-share"
    | "/api/v1/threads/{id}/guest-share/messages"
    | "/api/v1/threads/{id}/guest-share/messages/{msg_id}/dismiss"
    | "/api/v1/threads/{id}/guest-share/redeem"
    | "/api/v1/threads/{id}/handoff-answer"
    | "/api/v1/threads/{id}/handoff/adopt"
    | "/api/v1/threads/{id}/handoff/start"
    | "/api/v1/threads/{id}/issues/link"
    | "/api/v1/threads/{id}/issues/unlink"
    | "/api/v1/threads/{id}/limit-recovery"
    | "/api/v1/threads/{id}/link-answer"
    | "/api/v1/threads/{id}/mcp-app-context"
    | "/api/v1/threads/{id}/merge-back"
    | "/api/v1/threads/{id}/pull-requests/{op}"
    | "/api/v1/threads/{id}/queue"
    | "/api/v1/threads/{id}/queue/{queue_id}/promote"
    | "/api/v1/threads/{id}/queue/resume"
    | "/api/v1/threads/{id}/read"
    | "/api/v1/threads/{id}/rewind"
    | "/api/v1/threads/{id}/search"
    | "/api/v1/threads/{id}/secret"
    | "/api/v1/threads/{id}/send"
    | "/api/v1/threads/{id}/session/detach"
    | "/api/v1/threads/{id}/side-chats/{side_id}/promote"
    | "/api/v1/threads/{id}/steer"
    | "/api/v1/threads/{id}/todos"
    | "/api/v1/threads/{id}/tool-overrides"
    | "/api/v1/threads/search"
    | "/api/v1/vault/get"
    | "/api/v1/vault/set"
    | "/api/v1/voice/speak"
    | "/api/v1/voice/transcribe"
    | "/api/v1/webhooks"
    | "/api/v1/webhooks/{id}"
    | "/api/v1/webhooks/{id}/rotate-token"
    | "/api/v1/webhooks/{id}/trigger"
    | "/api/v1/workflows"
    | "/api/v1/workflows/{id}/answer"
    | "/api/v1/workflows/{id}/cancel"
    | "/api/v1/workflows/{id}/resume"
    | "/api/v1/workflows/{id}/start"
    | "/api/v1/workflows/about"
    | "/api/v1/workflows/definitions"
    | "/api/v1/workflows/signals/{token}"
    | "/api/v1/workspace/entries/batch"
    | "/api/v1/worktrees/checkpoints"
    | "/api/v1/worktrees/cleanup/preview"
    | "/api/v1/worktrees/cleanup/run"
    | "/api/v1/worktrees/layout/approve"
    | "/api/v1/worktrees/preserved-branches/resolve"
    | "/mcp/orchestrator";
  readonly PUT:
    | "/api/v1/extensions/{id}/http"
    | "/api/v1/extensions/{id}/http/*rest"
    | "/api/v1/extensions/{id}/kv/{key}"
    | "/api/v1/extensions/{id}/marks/{kind}/{entity}/{name}"
    | "/api/v1/settings"
    | "/api/v1/workflows/definitions/{name}"
    | "/api/v1/workspace/file";
}

export type FalqMethodName = keyof FalqRoutesByMethod;
export type FalqPathForMethod<M extends FalqMethodName> = FalqRoutesByMethod[M];

type ExtractPathParamNames<P extends string> =
  P extends `${string}{${infer Param}}${infer Rest}`
    ? Param | ExtractPathParamNames<Rest>
    : never;

export type FalqPathParams<P extends string> =
  [ExtractPathParamNames<P>] extends [never]
    ? Readonly<Record<string, never>> | undefined
    : { readonly [K in ExtractPathParamNames<P>]: string | number };

export function interpolateFalqPath<P extends string>(
  templatePath: P,
  params?: Readonly<Record<string, string | number>>,
): string {
  return templatePath.replace(/\{([^}]+)\}/g, (_, key: string) => {
    const val = params?.[key];
    if (val === undefined) {
      throw new Error(`Missing required Falq route parameter '${key}' for '${templatePath}'.`);
    }
    return encodeURIComponent(String(val));
  });
}

export function appendFalqQuery(path: string, query?: FalqRouteQuery): string {
  if (!query) return path;
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined) search.set(k, String(v));
  }
  const qs = search.toString();
  if (qs === "") return path;
  return path.includes("?") ? `${path}&${qs}` : `${path}?${qs}`;
}

export function buildFalqRoutePath<
  M extends FalqMethodName,
  P extends FalqPathForMethod<M>,
>(
  _method: M,
  templatePath: P,
  params?: FalqPathParams<P>,
  query?: FalqRouteQuery,
): string {
  const interpolated = interpolateFalqPath(
    templatePath,
    params as Readonly<Record<string, string | number>> | undefined,
  );
  return appendFalqQuery(interpolated, query);
}

export function callRoute<
  M extends FalqMethodName,
  P extends FalqPathForMethod<M>,
  T = unknown,
>(
  transport: GeneratedFalqTransport,
  method: M,
  templatePath: P,
  params?: FalqPathParams<P>,
  opts?: GeneratedFalqRequestOptions,
): Promise<T> {
  const fullPath = buildFalqRoutePath(method, templatePath, params, opts?.query);
  const forwardOpts =
    opts === undefined
      ? undefined
      : {
          ...(opts.json !== undefined ? { json: opts.json } : {}),
          ...(opts.body !== undefined ? { body: opts.body } : {}),
          ...(opts.headers !== undefined ? { headers: opts.headers } : {}),
        };
  return transport.request<T>(method, fullPath, forwardOpts);
}

export const FALQ_GENERATED_SCHEMA_NAMES = ["DevicePresence", "FalqSettings", "LuaUiActionReq", "PairingCreateReq", "PairingRedeemReply", "PairingRedeemReq", "PairingTokenReply", "ParsedPairUri", "PresenceReply", "PresenceUpdateReq", "PushAlert", "PushDevice", "PushDevicesReply", "PushRegisterReq", "SyncCursor", "ThemeSpec", "ThreadReadEvent", "ThreadReadReq"] as const;

export interface DevicePresence {
  readonly active_thread_id: string;
  readonly device_id: string;
  readonly focused: boolean;
  readonly last_seen_ms: number;
  readonly platform: string;
}

export interface FalqSettings {
  readonly appearance?: string;
  readonly auto_prune_worktrees?: boolean;
  readonly auto_scroll?: boolean;
  readonly compact_density?: boolean;
  readonly confirm_dangerous_commands?: boolean;
  readonly default_harness?: string;
  readonly default_model?: string;
  readonly default_reasoning_effort?: string;
  readonly diff_context_lines?: number;
  readonly diff_view_mode?: string;
  readonly follow_up_behavior?: string;
  readonly font_scale?: number;
  readonly haptics_enabled?: boolean;
  readonly project_grouping?: string;
  readonly psi_throttle_subagents?: boolean;
  readonly push_enabled?: boolean;
  readonly push_on_needs_input?: boolean;
  readonly push_on_turn_done?: boolean;
  readonly push_suppress_when_active?: boolean;
  readonly quiet_hours_end?: string;
  readonly quiet_hours_start?: string;
  readonly show_tool_timings?: boolean;
  readonly terminal_font_size?: number;
  readonly terminal_scrollback?: number;
  readonly theme_id?: string;
  readonly tts_enabled?: boolean;
  readonly tts_rate?: number;
  readonly voice_auto_send?: boolean;
  readonly voice_enabled?: boolean;
}

export interface LuaUiActionReq {
  readonly action_id: string;
  readonly payload_json?: string;
  readonly surface?: string;
  readonly thread_id?: string;
}

export interface PairingCreateReq {
  readonly label?: string;
  readonly server_url?: string;
  readonly ttl_sec?: number;
}

export interface PairingRedeemReply {
  readonly access_key: string;
  readonly environment_id: string;
  readonly ok?: boolean;
  readonly routes?: ReadonlyArray<string>;
  readonly server_url: string;
}

export interface PairingRedeemReq {
  readonly device_id?: string;
  readonly label?: string;
  readonly platform?: string;
  readonly token: string;
}

export interface PairingTokenReply {
  readonly expires_at_ms: number;
  readonly ok?: boolean;
  readonly pair_uri: string;
  readonly token: string;
}

export interface ParsedPairUri {
  readonly server_url: string;
  readonly token: string;
}

export interface PresenceReply {
  readonly devices?: ReadonlyArray<{
    readonly active_thread_id: string;
    readonly device_id: string;
    readonly focused: boolean;
    readonly last_seen_ms: number;
    readonly platform: string;
  }>;
  readonly ok?: boolean;
}

export interface PresenceUpdateReq {
  readonly active_thread_id?: string;
  readonly device_id: string;
  readonly focused?: boolean;
  readonly platform?: string;
}

export interface PushAlert {
  readonly call_id?: string;
  readonly created_at_ms?: number;
  readonly kind: string;
  readonly seq?: number;
  readonly thread_id: string;
  readonly title?: string;
}

export interface PushDevice {
  readonly created_at_ms: number;
  readonly device_id: string;
  readonly endpoint: string;
  readonly kind: string;
  readonly label: string;
  readonly last_seen_ms: number;
  readonly platform: string;
}

export interface PushDevicesReply {
  readonly devices?: ReadonlyArray<{
    readonly created_at_ms: number;
    readonly device_id: string;
    readonly endpoint: string;
    readonly kind: string;
    readonly label: string;
    readonly last_seen_ms: number;
    readonly platform: string;
  }>;
  readonly ok?: boolean;
}

export interface PushRegisterReq {
  readonly device_id: string;
  readonly endpoint: string;
  readonly kind?: string;
  readonly label?: string;
  readonly platform?: string;
}

export interface SyncCursor {
  readonly epoch?: number;
  readonly seq?: number;
}

export interface ThemeSpec {
  readonly appearance?: string;
  readonly dark?: Readonly<Record<string, string>>;
  readonly id: string;
  readonly light?: Readonly<Record<string, string>>;
  readonly name: string;
}

export interface ThreadReadEvent {
  readonly last_read_seq: number;
  readonly thread_id: string;
  readonly updated_at_ms: number;
}

export interface ThreadReadReq {
  readonly last_read_seq?: number;
}
