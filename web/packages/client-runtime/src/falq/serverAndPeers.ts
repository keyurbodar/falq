/** Server, Process & Observability Diagnostics + Cross-Machine `peerLinks.*` RPC handlers. */
import { EnvironmentId, MessageId, type ThreadId, TurnItemId } from "@falq/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
} from "@falq/contracts/orchestrationV2";
import { type PeerLink, type PeerLinkClientPairingResult, PeerLinkError, PeerLinkThreadReadError } from "@falq/contracts/peerLink";
import type { RuntimeMode } from "@falq/contracts/providerPolicy";
import { WS_METHODS } from "@falq/contracts/rpc";
import {
  type OtlpEndpointCheckResult,
  type ProviderRuntimeModeLimit,
  type ServerProcessResourceHistoryResult,
  ServerProviderUpdateError,
  ServerSelfUpdateError,
  type ServerSignalProcessResult,
  type ServerTelemetryStatus,
} from "@falq/contracts/server";
import { ServerSettingsError, type TelemetryTier, TextGeneratorError } from "@falq/contracts/settings";
import { type WrappedFamily, type WrappedHistory, WrappedReadError } from "@falq/contracts/wrapped";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { FalqClient } from "./client.ts";
import { asArray, asBoolean, asNonNegInt, asNumber, asRecord, asString, toUtc } from "./coerce.ts";
import { falqMachineEnvironmentId, falqMachineIdOf } from "./machines.ts";
import { at, falqAppThread, falqFolderProject } from "./mapping.ts";
import { type Handlers, messageOf, rereading } from "./rpc.ts";
import type { FalqStore } from "./store.ts";

const ALL_RUNTIME_MODES: ReadonlyArray<RuntimeMode> = ["approval-required", "auto-accept-edits", "auto", "full-access"];
const WRAPPED_FAMILIES = new Set(["claude", "codex", "gemini", "cursor", "opencode", "kiro", "muse", "pi", "fx", "other"]);
const PEER_ACCESS = new Set(["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"]);
const PAIR_REASONS = new Set(["link_access", "version", "refused", "unreachable"]);

const toBloodTier = (t: TelemetryTier) => (t === "full" ? "verbose" : t);
const fromBloodTier = (raw: string, fb: TelemetryTier): TelemetryTier => {
  const l = raw.toLowerCase();
  return l === "off" || l === "minimal" ? l : l === "standard" || l === "verbose" || l === "full" ? "full" : fb;
};
const normFamily = (raw: string): WrappedFamily => {
  const l = raw.trim().toLowerCase();
  return WRAPPED_FAMILIES.has(l) ? (l as WrappedFamily) : "other";
};
const cleanUrls = (raw: unknown) => asArray(raw).map((u) => asString(u).trim()).filter(Boolean);

function toPeerLink(raw: Record<string, unknown>, nowMs: number, fallbackUrl?: string): PeerLink {
  const link = asRecord(raw.link ?? raw.peer ?? raw);
  const rawEnvId = asString(link.environment_id || link.environmentId || link.peer_id || link.id, `peer-${nowMs}`).trim();
  const rawUrls = cleanUrls(link.urls);
  const singleUrl = asString(link.url || link.endpoint).trim();
  const urls = rawUrls.length > 0 ? rawUrls : singleUrl ? [singleUrl] : fallbackUrl?.trim() ? [fallbackUrl.trim()] : [];
  const rawAccess = asString(link.access, "full-access");
  const linkedMs = asNumber(link.linked_at_ms ?? link.created_at_ms, nowMs) || nowMs;
  const expiresMs = asNumber(link.expires_at_ms, linkedMs + 365 * 24 * 60 * 60 * 1000) || linkedMs + 365 * 24 * 60 * 60 * 1000;
  const lastReachedMs = asNumber(link.last_reached_at_ms, 0);
  return {
    environmentId: rawEnvId.startsWith("falq-machine:") ? EnvironmentId.make(rawEnvId) : falqMachineEnvironmentId(rawEnvId),
    label: asString(link.label || link.name, rawEnvId).trim() || rawEnvId,
    urls,
    access: (PEER_ACCESS.has(rawAccess) ? rawAccess : "full-access") as PeerLink["access"],
    linkedAt: at(linkedMs), expiresAt: at(expiresMs),
    lastReachedAt: lastReachedMs > 0 ? at(lastReachedMs) : null,
    lastError: asString(link.last_error).trim() || null,
  };
}

function toPairingResult(raw: Record<string, unknown>, environmentId: EnvironmentId, nowMs: number, fbLabel: string, fbUrls: ReadonlyArray<string>): PeerLinkClientPairingResult {
  const r = asRecord(raw.pairing ?? raw);
  const credential = asString(r.credential || r.pairing_code || r.code || r.token).trim();
  const label = asString(r.label, fbLabel).trim() || fbLabel;
  const urls = cleanUrls(r.urls);
  const resolvedUrls = urls.length > 0 ? urls : [...fbUrls];
  if (credential) {
    return { type: "credential", environmentId, label, urls: resolvedUrls, credential, expiresAt: at(asNumber(r.expires_at_ms, nowMs + 10 * 60_000) || nowMs + 10 * 60_000) };
  }
  const reason = asString(r.reason, "refused");
  return { type: "unsupported", environmentId, label, urls: resolvedUrls, reason: (PAIR_REASONS.has(reason) ? reason : "refused") as "refused" };
}

function toPeerTurnItems(raw: Record<string, unknown>, threadId: ThreadId, nowMs: number): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  return asArray(raw.items ?? raw.events).map((entry, i): OrchestrationV2ProjectedTurnItem => {
    const r = asRecord(entry);
    if (r.item !== undefined && typeof r.item === "object" && r.item !== null) return r as unknown as OrchestrationV2ProjectedTurnItem;
    const id = TurnItemId.make(asString(r.id || r.item_id, `peer-item-${i}`) || `peer-item-${i}`);
    const messageId = MessageId.make(String(id));
    const text = asString(r.text || r.content);
    const kind = asString(r.kind || r.role, "assistant");
    const stamp = at(asNumber(r.created_at_ms, nowMs) || nowMs);
    const base = {
      id, threadId, runId: null, nodeId: null, providerThreadId: null, providerTurnId: null,
      nativeItemRef: null, parentItemId: null, ordinal: i, title: null,
      startedAt: stamp, updatedAt: stamp, completedAt: stamp, status: "completed" as const,
    };
    const item: OrchestrationV2TurnItem = kind === "user" || kind === "user_message"
      ? { ...base, createdBy: "user" as const, creationSource: "server" as const, type: "user_message", messageId, text, attachments: [], inputIntent: "turn_start" }
      : { ...base, type: "assistant_message", messageId, text, streaming: false };
    return { position: i, visibility: "local", sourceThreadId: threadId, sourceItemId: id, item };
  });
}

function buildPeerThreadProjection(raw: Record<string, unknown>, threadId: ThreadId, nowMs: number): OrchestrationV2ThreadProjection {
  const visibleTurnItems = toPeerTurnItems(raw, threadId, nowMs);
  const cwd = asString(raw.cwd, "/").trim() || "/";
  const thread = falqAppThread(
    {
      id: threadId, title: asString(raw.title, `Linked thread ${threadId}`).trim() || `Linked thread ${threadId}`,
      cwd, model: asString(raw.model), harness: asString(raw.harness, "adk"), machine_id: asString(raw.machine_id, "peer"),
      interaction_mode: "default", runtime_mode: "full-access", status: "idle", brief: "", provider_session_ids_json: "{}",
      created_at: nowMs, updated_at: nowMs, pinned: false, archived: false, settled: false, snoozed_until_ms: 0, unread: false, tags_json: "[]",
    },
    falqFolderProject(cwd, nowMs), undefined, null,
  );
  return {
    thread, runs: [], attempts: [], nodes: [], subagents: [], providerSessions: [], providerThreads: [], providerTurns: [],
    runtimeRequests: [], messages: [], plans: [], turnItems: visibleTurnItems.map((e) => e.item),
    checkpointScopes: [], checkpoints: [], contextHandoffs: [], contextTransfers: [], visibleTurnItems, updatedAt: at(nowMs),
  };
}

const peerErr = (reason: "unreachable" | "unknown_link" = "unreachable") => (cause: unknown) =>
  new PeerLinkError({ reason, message: messageOf(cause), cause });
const peerThreadErr = (label: string) => (cause: unknown) =>
  new PeerLinkThreadReadError({ reason: "unreachable", label, message: messageOf(cause), cause });

export function serverAndPeerHandlers({ client, store }: { readonly client: FalqClient; readonly store: FalqStore }): Handlers {
  const peerMeta = (environmentId: EnvironmentId) => {
    const machine = store.machines().find((m) => falqMachineEnvironmentId(m.id) === environmentId || m.id === environmentId);
    const peerId = falqMachineIdOf(environmentId) ?? String(environmentId);
    return { peerId, label: machine?.name.trim() || peerId, urls: machine?.endpoint.trim() ? [machine.endpoint.trim()] : [] };
  };

  return {
    [WS_METHODS.serverProbe]: () =>
      client.serverProbe().pipe(Effect.map((raw) => { const ts = asNumber(raw.timestamp_ms, store.now()); return { serverTime: new Date(ts > 0 ? ts : store.now()).toISOString() }; })),
    [WS_METHODS.serverReportClientActivity]: (i) => {
      const scope = i.scopes.find((s) => s.type === "thread");
      return client.updatePresence({ device_id: i.clientId, platform: i.clientKind, focused: i.focused, ...(scope?.type === "thread" ? { active_thread_id: scope.threadId } : {}) }).pipe(Effect.asVoid);
    },
    [WS_METHODS.serverReportClientError]: (i) =>
      client.serverClientError({ source: i.source, client: i.runtime, message: i.errorTag, ...(i.appFrames !== undefined ? { stack: i.appFrames.join("\n") } : {}) }).pipe(Effect.map((raw) => asBoolean(raw.recorded, true))),
    [WS_METHODS.serverGetProcessResourceHistory]: (i) =>
      client.serverProcessesHistory({ window_ms: i.windowMs, bucket_ms: i.bucketMs, ...(i.sinceTimestamp !== undefined ? { since_ms: i.sinceTimestamp } : {}) }).pipe(
        Effect.map((raw): ServerProcessResourceHistoryResult => {
          const nowMs = asNumber(raw.timestamp_ms, store.now()) || store.now(), readAt = toUtc(nowMs);
          const procs = asArray(raw.processes), pressure = asRecord(raw.pressure);
          const avgCpu = asNumber(asRecord(pressure.cpu).some_avg10, 0);
          const rssBytes = Math.max(0, (asNonNegInt(pressure.mem_total_kib) - asNonNegInt(pressure.mem_available_kib)) * 1024);
          return {
            readAt, windowMs: i.windowMs, bucketMs: i.bucketMs, sampleIntervalMs: Math.max(1_000, i.bucketMs), retainedSampleCount: 1, totalCpuSecondsApprox: 0,
            buckets: [{ startedAt: toUtc(Math.max(0, nowMs - Math.max(1, i.bucketMs))), endedAt: readAt, avgCpuPercent: avgCpu, maxCpuPercent: avgCpu, maxRssBytes: rssBytes, maxProcessCount: procs.length }],
            topProcesses: procs.map((entry, idx) => {
              const p = asRecord(entry), pid = Math.max(1, asNonNegInt(p.pid, idx + 1));
              const label = asString(p.label || p.turn_id, `process-${pid}`).trim() || `process-${pid}`;
              const startedAtMs = asNumber(p.started_at_ms, nowMs) || nowMs;
              return { processKey: `${pid}:${startedAtMs}`, pid, ppid: 0, command: label, name: label, depth: 0, isServerRoot: false, firstSeenAt: toUtc(startedAtMs), lastSeenAt: readAt, currentCpuPercent: 0, avgCpuPercent: 0, maxCpuPercent: 0, cpuSecondsApprox: 0, currentRssBytes: 0, maxRssBytes: 0, sampleCount: 1 };
            }),
            error: Option.none(),
          };
        }),
      ),
    [WS_METHODS.serverSignalProcess]: (i) =>
      client.serverProcessesSignal({ terminal_id: String(i.pid), pid: i.pid, start_time_ms: i.startTimeMs, signal: i.signal }).pipe(
        Effect.map((raw): ServerSignalProcessResult => {
          const detail = asString(raw.detail || raw.message).trim();
          return { pid: i.pid, signal: i.signal, signaled: typeof raw.signaled === "boolean" ? raw.signaled : asNumber(raw.signaled, 0) > 0, message: detail ? Option.some(detail) : Option.none() };
        }),
      ),
    [WS_METHODS.serverGetWrappedHistory]: () =>
      client.serverWrappedHistory().pipe(
        Effect.map((raw): WrappedHistory => {
          const providers = asArray(raw.providers).map(asRecord);
          return {
            threads: store.threads().map((t) => t.id),
            models: providers.map((r) => { const name = asString(r.provider, "adk").trim() || "adk"; return { name, family: normFamily(name) }; }),
            prompts: [], settled: [], turns: [], tasks: [],
            spend: {
              since: asNonNegInt(raw.generated_at_ms, store.now()),
              items: providers.map((r, m) => ({ t: 0, m, d: asString(r.provider, "adk").trim() || "adk", usd: Math.max(0, asNumber(r.cost_micro_usd, 0) / 1_000_000) })),
            },
          };
        }),
        Effect.mapError((cause) => new WrappedReadError({ cause })),
      ),
    [WS_METHODS.serverListTextGeneratorModels]: (i) =>
      client.listModels().pipe(
        Effect.map((raw) => {
          const models = asArray(raw.models).flatMap((e) => {
            const r = asRecord(e), id = asString(r.id || r.slug || r.name).trim();
            return id ? [{ id, name: asString(r.name || r.label || r.id, id).trim() || id }] : [];
          });
          const testedModel = i.test === true ? (i.model ?? models[0]?.id) : undefined;
          return { models, ...(testedModel !== undefined ? { testedModel } : {}) };
        }),
        Effect.mapError((cause) => new TextGeneratorError({ detail: messageOf(cause) })),
      ),
    [WS_METHODS.serverGetProviderRuntimeModeLimits]: ({ instanceId }) =>
      client.serverRuntimeModeLimits().pipe(
        Effect.map((raw) => {
          const matched = asArray(raw.harnesses).map(asRecord).find((h) => asString(h.harness).trim() === instanceId);
          if (!matched) return { limits: [] as ReadonlyArray<ProviderRuntimeModeLimit> };
          const allowed = new Set(asArray(matched.allowed_modes).map((m) => asString(m).trim()));
          return { limits: ALL_RUNTIME_MODES.filter((m) => allowed.size > 0 && !allowed.has(m)).map((mode): ProviderRuntimeModeLimit => ({ mode, reason: "settings" })) };
        }),
      ),
    [WS_METHODS.serverCheckOtlpEndpoint]: (i) => {
      const startedMs = store.now();
      return client.serverOtlpCheck({ endpoint: i.url, signal: i.signal }).pipe(
        Effect.map((raw): OtlpEndpointCheckResult => {
          if (asBoolean(raw.reachable)) return { _tag: "Accepted", latencyMs: Math.max(0, store.now() - startedMs) };
          const status = asNumber(raw.status_code, 0);
          return status > 0 ? { _tag: "Rejected", status } : { _tag: "Unreachable", timedOut: asString(raw.detail).toLowerCase().includes("timeout") };
        }),
      );
    },
    [WS_METHODS.serverSetTelemetryTier]: ({ tier }) =>
      client.serverTelemetryTier({ tier: toBloodTier(tier) }).pipe(
        Effect.map((raw): ServerTelemetryStatus => { const eff = fromBloodTier(asString(raw.tier), tier); return { effectiveTier: eff, configuredTier: eff }; }),
        Effect.mapError((cause) => new ServerSettingsError({ settingsPath: "/api/v1/server/telemetry-tier", operation: "write-file", cause })),
      ),
    [WS_METHODS.serverUpdateProvider]: ({ provider }) =>
      client.refreshModels.pipe(
        Effect.tap(({ models }) => Effect.sync(() => store.setModels(models))),
        Effect.map(() => ({ providers: store.config().providers })),
        Effect.mapError((cause) => new ServerProviderUpdateError({ provider, reason: messageOf(cause), cause })),
      ),
    [WS_METHODS.serverUpdateServer]: () =>
      client.refreshModels.pipe(
        Effect.flatMap(() => Effect.fail(new ServerSelfUpdateError({ reason: "Self-update is managed outside this Falq server session." }))),
        Effect.mapError((cause) =>
          cause instanceof ServerSelfUpdateError
            ? cause
            : new ServerSelfUpdateError({ reason: messageOf(cause) || "Self-update is unavailable on this Falq server." }),
        ),
      ),
    [WS_METHODS.serverUpdateServerWithProgress]: () =>
      Stream.fromEffect(
        client.refreshModels.pipe(
          Effect.flatMap(() => Effect.fail(new ServerSelfUpdateError({ reason: "Self-update is managed outside this Falq server session." }))),
          Effect.mapError((cause) =>
            cause instanceof ServerSelfUpdateError
              ? cause
              : new ServerSelfUpdateError({ reason: messageOf(cause) || "Self-update is unavailable on this Falq server." }),
          ),
        ),
      ),

    [WS_METHODS.peerLinksLink]: (i) =>
      client.peerLinksLink({
        url: i.url, pairing_code: i.pairingCode, access: i.access,
        ...(i.alternateUrls !== undefined ? { alternate_urls: i.alternateUrls } : {}),
        ...(i.expectedEnvironmentId !== undefined ? { expected_environment_id: i.expectedEnvironmentId } : {}),
        ...(i.expectedLabel !== undefined ? { expected_label: i.expectedLabel } : {}),
      }).pipe(Effect.map((raw) => toPeerLink(raw, store.now(), i.url)), Effect.mapError(peerErr())),
    [WS_METHODS.peerLinksUnlink]: ({ environmentId }) =>
      client.peerLinksUnlink({ peer_id: peerMeta(environmentId).peerId, environment_id: environmentId }).pipe(
        Effect.map((raw) => ({ removed: asBoolean(raw.removed, asBoolean(raw.ok, true)), ...(typeof raw.ended_there === "boolean" ? { endedThere: raw.ended_there } : {}) })),
        Effect.mapError(peerErr("unknown_link")),
      ),
    [WS_METHODS.peerLinksPairClient]: ({ environmentId }) => {
      const { peerId, label, urls } = peerMeta(environmentId);
      return client.peerLinksPairClient({ peer_id: peerId, environment_id: environmentId }).pipe(
        Effect.map((raw) => toPairingResult(raw, environmentId, store.now(), label, urls)), Effect.mapError(peerErr()),
      );
    },
    [WS_METHODS.peerLinksPairLink]: ({ environmentId, access }) => {
      const { peerId, label, urls } = peerMeta(environmentId);
      return client.peerLinksPairLink({ peer_id: peerId, environment_id: environmentId, access }).pipe(
        Effect.map((raw) => toPairingResult(raw, environmentId, store.now(), label, urls)), Effect.mapError(peerErr()),
      );
    },
    [WS_METHODS.peerLinksThreadHistoryPage]: ({ environmentId, threadId, cursor }) => {
      const { peerId, label } = peerMeta(environmentId);
      return client.peerLinksThreadHistory(peerId, threadId, { cursor }).pipe(
        Effect.map((raw): OrchestrationV2ThreadHistoryPage => {
          const nextCursor = asString(raw.next_cursor ?? raw.nextCursor).trim() || null;
          return {
            snapshotSequence: asNonNegInt(raw.snapshot_sequence ?? raw.snapshotSequence, store.sequence),
            items: toPeerTurnItems(raw, threadId, store.now()), nextCursor,
            hasMoreHistory: asBoolean(raw.has_more ?? raw.hasMoreHistory, nextCursor !== null),
          };
        }),
        Effect.mapError(peerThreadErr(label)),
      );
    },
    [WS_METHODS.peerLinksThreadItem]: ({ environmentId, threadId, itemId }) => {
      const { peerId, label } = peerMeta(environmentId);
      return client.peerLinksThreadItem(peerId, threadId, itemId).pipe(
        Effect.map((raw) => {
          const itemRaw = raw.item ?? raw;
          const projected = toPeerTurnItems({ items: itemRaw !== null && typeof itemRaw === "object" ? [itemRaw] : [] }, threadId, store.now());
          return { item: projected[0]?.item ?? null };
        }),
        Effect.mapError(peerThreadErr(label)),
      );
    },
    [WS_METHODS.peerLinksSubscribeThread]: ({ environmentId, threadId }) => {
      const { peerId, label } = peerMeta(environmentId);
      const readSnap = client.peerLinksThreadHistory(peerId, threadId).pipe(
        Effect.map((raw): OrchestrationV2ThreadStreamItem => {
          const nextCursor = asString(raw.next_cursor ?? raw.nextCursor).trim() || null;
          return {
            kind: "snapshot",
            snapshotSequence: asNonNegInt(raw.snapshot_sequence ?? raw.snapshotSequence, store.nextSequence()),
            projection: buildPeerThreadProjection(raw, threadId, store.now()),
            historyCursor: nextCursor,
            hasMoreHistory: asBoolean(raw.has_more ?? raw.hasMoreHistory, nextCursor !== null),
          };
        }),
        Effect.mapError(peerThreadErr(label)),
      );
      return rereading(readSnap, (notify) =>
        store.listenEvents((ev) => {
          if (ev.event !== "peer_links_updated") return;
          if ((ev.data.peer_id === "" || ev.data.peer_id === peerId || ev.data.peer_id === environmentId) && (ev.data.thread_id === "" || ev.data.thread_id === threadId)) notify();
        }),
      );
    },
  };
}
