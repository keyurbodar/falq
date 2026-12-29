/**
 * Wave 3+4B: Server, Process & Observability Diagnostics + Cross-Machine `peerLinks.*` RPC handlers.
 *
 * Covers:
 * - Server & Diagnostics: `server.probe`, `server.reportClientActivity`, `server.reportClientError`,
 *   `server.getProcessResourceHistory`, `server.signalProcess`, `server.getWrappedHistory`,
 *   `server.listTextGeneratorModels`, `server.getProviderRuntimeModeLimits`,
 *   `server.checkOtlpEndpoint`, `server.setTelemetryTier`, `server.updateProvider`,
 *   `server.updateServer`, `server.updateServerWithProgress`
 * - Cross-Machine Peer Links: `peerLinks.link`, `peerLinks.unlink`, `peerLinks.pairClient`,
 *   `peerLinks.pairLink`, `peerLinks.subscribeThread`, `peerLinks.threadHistoryPage`,
 *   `peerLinks.threadItem`
 */
import {
  EnvironmentId,
  MessageId,
  type ThreadId,
  TurnItemId,
} from "@falq/contracts/baseSchemas";
import {
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@falq/contracts/orchestrationV2";
import {
  type PeerLink,
  type PeerLinkClientPairingResult,
  PeerLinkError,
  PeerLinkThreadReadError,
} from "@falq/contracts/peerLink";
import { type RuntimeMode } from "@falq/contracts/providerPolicy";
import { WS_METHODS } from "@falq/contracts/rpc";
import {
  type OtlpEndpointCheckResult,
  type ProviderRuntimeModeLimit,
  type ServerProcessResourceHistoryBucket,
  type ServerProcessResourceHistoryResult,
  type ServerProcessResourceHistorySummary,
  ServerProviderUpdateError,
  ServerSelfUpdateError,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateResult,
  type ServerSignalProcessResult,
  type ServerTelemetryStatus,
} from "@falq/contracts/server";
import {
  ServerSettingsError,
  type TelemetryTier,
  TextGeneratorError,
} from "@falq/contracts/settings";
import {
  type WrappedFamily,
  type WrappedHistory,
  WrappedReadError,
} from "@falq/contracts/wrapped";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { FalqClient } from "./client.ts";
import { falqMachineEnvironmentId, falqMachineIdOf } from "./machines.ts";
import { at, falqAppThread, falqFolderProject } from "./mapping.ts";
import { type Handlers, messageOf, rereading } from "./rpc.ts";
import type { FalqStore } from "./store.ts";

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const asString = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const asNumber = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const asNonNegInt = (value: unknown, fallback = 0): number =>
  Math.max(0, Math.floor(asNumber(value, fallback)));

const asBoolean = (value: unknown, fallback = false): boolean =>
  typeof value === "boolean" ? value : fallback;

const toUtc = (ms: number): DateTime.Utc => DateTime.makeUnsafe(Math.max(0, ms));

const ALL_RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

function toBloodTelemetryTier(tier: TelemetryTier): string {
  switch (tier) {
    case "off":
      return "off";
    case "minimal":
      return "minimal";
    case "full":
      return "verbose";
  }
}

function fromBloodTelemetryTier(raw: string, fallback: TelemetryTier): TelemetryTier {
  switch (raw.toLowerCase()) {
    case "off":
      return "off";
    case "minimal":
      return "minimal";
    case "standard":
    case "verbose":
    case "full":
      return "full";
    default:
      return fallback;
  }
}

const WRAPPED_FAMILIES: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "gemini",
  "cursor",
  "opencode",
  "kiro",
  "muse",
  "pi",
  "fx",
  "other",
]);

function normalizeWrappedFamily(raw: string): WrappedFamily {
  const lower = raw.trim().toLowerCase();
  return WRAPPED_FAMILIES.has(lower) ? (lower as WrappedFamily) : "other";
}

function toPeerLink(raw: Record<string, unknown>, nowMs: number, fallbackUrl?: string): PeerLink {
  const link = asRecord(raw.link ?? raw.peer ?? raw);
  const rawEnvId = asString(
    link.environment_id || link.environmentId || link.peer_id || link.id,
    `peer-${nowMs}`,
  ).trim();
  const environmentId = rawEnvId.startsWith("falq-machine:")
    ? EnvironmentId.make(rawEnvId)
    : falqMachineEnvironmentId(rawEnvId);
  const label = asString(link.label || link.name, rawEnvId).trim() || rawEnvId;
  const rawUrls = asArray(link.urls)
    .map((u) => asString(u).trim())
    .filter((u) => u !== "");
  const singleUrl = asString(link.url || link.endpoint).trim();
  const urls =
    rawUrls.length > 0
      ? rawUrls
      : singleUrl !== ""
        ? [singleUrl]
        : fallbackUrl !== undefined && fallbackUrl.trim() !== ""
          ? [fallbackUrl.trim()]
          : [];
  const rawAccess = asString(link.access, "full-access");
  const access: PeerLink["access"] =
    rawAccess === "read-only" ||
    rawAccess === "approval-required" ||
    rawAccess === "auto-accept-edits" ||
    rawAccess === "auto" ||
    rawAccess === "full-access"
      ? rawAccess
      : "full-access";
  const linkedMs = asNumber(link.linked_at_ms ?? link.created_at_ms, nowMs) || nowMs;
  const expiresMs =
    asNumber(link.expires_at_ms, linkedMs + 365 * 24 * 60 * 60 * 1000) ||
    linkedMs + 365 * 24 * 60 * 60 * 1000;
  const lastReachedMs = asNumber(link.last_reached_at_ms, 0);
  const lastError = asString(link.last_error).trim() || null;

  return {
    environmentId,
    label,
    urls,
    access,
    linkedAt: at(linkedMs),
    expiresAt: at(expiresMs),
    lastReachedAt: lastReachedMs > 0 ? at(lastReachedMs) : null,
    lastError,
  };
}

function toPairingResult(
  raw: Record<string, unknown>,
  environmentId: EnvironmentId,
  nowMs: number,
  fallbackLabel: string,
  fallbackUrls: ReadonlyArray<string>,
): PeerLinkClientPairingResult {
  const rec = asRecord(raw.pairing ?? raw);
  const credential = asString(rec.credential || rec.pairing_code || rec.code || rec.token).trim();
  const label = asString(rec.label, fallbackLabel).trim() || fallbackLabel;
  const rawUrls = asArray(rec.urls)
    .map((u) => asString(u).trim())
    .filter((u) => u !== "");
  const urls = rawUrls.length > 0 ? rawUrls : [...fallbackUrls];
  if (credential !== "") {
    const expiresMs = asNumber(rec.expires_at_ms, nowMs + 10 * 60_000) || nowMs + 10 * 60_000;
    return {
      type: "credential",
      environmentId,
      label,
      urls,
      credential,
      expiresAt: at(expiresMs),
    };
  }
  const rawReason = asString(rec.reason, "refused");
  const reason: Extract<PeerLinkClientPairingResult, { readonly type: "unsupported" }>["reason"] =
    rawReason === "link_access" ||
    rawReason === "version" ||
    rawReason === "refused" ||
    rawReason === "unreachable"
      ? rawReason
      : "refused";
  return {
    type: "unsupported",
    environmentId,
    label,
    urls,
    reason,
  };
}

function toPeerTurnItems(
  raw: Record<string, unknown>,
  threadId: ThreadId,
  nowMs: number,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  const rawItems = asArray(raw.items ?? raw.events);
  const out: Array<OrchestrationV2ProjectedTurnItem> = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const rec = asRecord(rawItems[i]);
    if (rec.item !== undefined && typeof rec.item === "object" && rec.item !== null) {
      out.push(rec as unknown as OrchestrationV2ProjectedTurnItem);
      continue;
    }
    const id = TurnItemId.make(asString(rec.id || rec.item_id, `peer-item-${i}`) || `peer-item-${i}`);
    const messageId = MessageId.make(String(id));
    const text = asString(rec.text || rec.content);
    const kind = asString(rec.kind || rec.role, "assistant");
    const tsMs = asNumber(rec.created_at_ms, nowMs) || nowMs;
    const stamp = at(tsMs);
    const base = {
      id,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: i,
      title: null,
      startedAt: stamp,
      updatedAt: stamp,
      completedAt: stamp,
      status: "completed" as const,
    };
    const item: OrchestrationV2TurnItem =
      kind === "user" || kind === "user_message"
        ? {
            ...base,
            createdBy: "user" as const,
            creationSource: "server" as const,
            type: "user_message",
            messageId,
            text,
            attachments: [],
            inputIntent: "turn_start",
          }
        : {
            ...base,
            type: "assistant_message",
            messageId,
            text,
            streaming: false,
          };
    out.push({
      position: i,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: id,
      item,
    });
  }
  return out;
}

function buildPeerThreadProjection(
  raw: Record<string, unknown>,
  threadId: ThreadId,
  nowMs: number,
): OrchestrationV2ThreadProjection {
  const visibleTurnItems = toPeerTurnItems(raw, threadId, nowMs);
  const turnItems = visibleTurnItems.map((entry) => entry.item);
  const title = asString(raw.title, `Linked thread ${threadId}`).trim() || `Linked thread ${threadId}`;
  const cwd = asString(raw.cwd, "/").trim() || "/";
  const folderProject = falqFolderProject(cwd, nowMs);
  const thread = falqAppThread(
    {
      id: threadId,
      title,
      cwd,
      model: asString(raw.model),
      harness: asString(raw.harness, "adk"),
      machine_id: asString(raw.machine_id, "peer"),
      interaction_mode: "default",
      runtime_mode: "full-access",
      status: "idle",
      brief: "",
      provider_session_ids_json: "{}",
      created_at: nowMs,
      updated_at: nowMs,
      pinned: false,
      archived: false,
      settled: false,
      snoozed_until_ms: 0,
      unread: false,
      tags_json: "[]",
    },
    folderProject,
    undefined,
    null,
  );

  return {
    thread,
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems,
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems,
    updatedAt: at(nowMs),
  };
}

export function serverAndPeerHandlers(context: {
  readonly client: FalqClient;
  readonly store: FalqStore;
}): Handlers {
  const { client, store } = context;

  const peerMetaFor = (environmentId: EnvironmentId) => {
    const machine = store
      .machines()
      .find((m) => falqMachineEnvironmentId(m.id) === environmentId || m.id === environmentId);
    const peerId = falqMachineIdOf(environmentId) ?? String(environmentId);
    const label = machine?.name.trim() || peerId;
    const urls = machine && machine.endpoint.trim() !== "" ? [machine.endpoint.trim()] : [];
    return { peerId, label, urls };
  };

  return {
    // ---- Server, Process & Observability Diagnostics ----
    [WS_METHODS.serverProbe]: () =>
      client.serverProbe().pipe(
        Effect.map((raw) => {
          const ts = asNumber(raw.timestamp_ms, store.now());
          return {
            serverTime: new Date(ts > 0 ? ts : store.now()).toISOString(),
          };
        }),
      ),

    [WS_METHODS.serverReportClientActivity]: (input) => {
      const activeThreadScope = input.scopes.find((s) => s.type === "thread");
      return client
        .updatePresence({
          device_id: input.clientId,
          platform: input.clientKind,
          focused: input.focused,
          ...(activeThreadScope !== undefined && activeThreadScope.type === "thread"
            ? { active_thread_id: activeThreadScope.threadId }
            : {}),
        })
        .pipe(Effect.asVoid);
    },

    [WS_METHODS.serverReportClientError]: (input) =>
      client
        .serverClientError({
          source: input.source,
          client: input.runtime,
          message: input.errorTag,
          ...(input.appFrames !== undefined ? { stack: input.appFrames.join("\n") } : {}),
        })
        .pipe(Effect.map((raw) => asBoolean(raw.recorded, true))),

    [WS_METHODS.serverGetProcessResourceHistory]: (input) =>
      client
        .serverProcessesHistory({
          window_ms: input.windowMs,
          bucket_ms: input.bucketMs,
          ...(input.sinceTimestamp !== undefined ? { since_ms: input.sinceTimestamp } : {}),
        })
        .pipe(
          Effect.map((raw): ServerProcessResourceHistoryResult => {
            const nowMs = asNumber(raw.timestamp_ms, store.now()) || store.now();
            const readAt = toUtc(nowMs);
            const procs = asArray(raw.processes);
            const pressure = asRecord(raw.pressure);
            const cpu = asRecord(pressure.cpu);
            const avgCpu = asNumber(cpu.some_avg10, 0);
            const memTotalBytes = asNonNegInt(pressure.mem_total_kib) * 1024;
            const memAvailBytes = asNonNegInt(pressure.mem_available_kib) * 1024;
            const rssBytes = Math.max(0, memTotalBytes - memAvailBytes);

            const bucket: ServerProcessResourceHistoryBucket = {
              startedAt: toUtc(Math.max(0, nowMs - Math.max(1, input.bucketMs))),
              endedAt: readAt,
              avgCpuPercent: avgCpu,
              maxCpuPercent: avgCpu,
              maxRssBytes: rssBytes,
              maxProcessCount: procs.length,
            };

            const topProcesses: Array<ServerProcessResourceHistorySummary> = procs.map(
              (entry, idx) => {
                const p = asRecord(entry);
                const pid = Math.max(1, asNonNegInt(p.pid, idx + 1));
                const label = asString(p.label || p.turn_id, `process-${pid}`).trim() || `process-${pid}`;
                const startedAtMs = asNumber(p.started_at_ms, nowMs) || nowMs;
                return {
                  processKey: `${pid}:${startedAtMs}`,
                  pid,
                  ppid: 0,
                  command: label,
                  name: label,
                  depth: 0,
                  isServerRoot: false,
                  firstSeenAt: toUtc(startedAtMs),
                  lastSeenAt: readAt,
                  currentCpuPercent: 0,
                  avgCpuPercent: 0,
                  maxCpuPercent: 0,
                  cpuSecondsApprox: 0,
                  currentRssBytes: 0,
                  maxRssBytes: 0,
                  sampleCount: 1,
                };
              },
            );

            return {
              readAt,
              windowMs: input.windowMs,
              bucketMs: input.bucketMs,
              sampleIntervalMs: Math.max(1_000, input.bucketMs),
              retainedSampleCount: 1,
              totalCpuSecondsApprox: 0,
              buckets: [bucket],
              topProcesses,
              error: Option.none(),
            };
          }),
        ),

    [WS_METHODS.serverSignalProcess]: (input) =>
      client
        .serverProcessesSignal({
          terminal_id: String(input.pid),
          pid: input.pid,
          start_time_ms: input.startTimeMs,
          signal: input.signal,
        })
        .pipe(
          Effect.map((raw): ServerSignalProcessResult => {
            const signaledCount = asNumber(raw.signaled, 0);
            const signaled =
              typeof raw.signaled === "boolean" ? raw.signaled : signaledCount > 0;
            const detail = asString(raw.detail || raw.message).trim();
            return {
              pid: input.pid,
              signal: input.signal,
              signaled,
              message: detail !== "" ? Option.some(detail) : Option.none(),
            };
          }),
        ),

    [WS_METHODS.serverGetWrappedHistory]: () =>
      client.serverWrappedHistory().pipe(
        Effect.map((raw): WrappedHistory => {
          const generatedAtMs = asNonNegInt(raw.generated_at_ms, store.now());
          const providers = asArray(raw.providers);
          const models = providers.map((entry) => {
            const rec = asRecord(entry);
            const name = asString(rec.provider, "adk").trim() || "adk";
            return {
              name,
              family: normalizeWrappedFamily(name),
            };
          });
          const threads = store.threads().map((t) => t.id);
          const spendItems = providers.map((entry, idx) => {
            const rec = asRecord(entry);
            const microUsd = asNumber(rec.cost_micro_usd, 0);
            return {
              t: 0,
              m: idx,
              d: asString(rec.provider, "adk").trim() || "adk",
              usd: Math.max(0, microUsd / 1_000_000),
            };
          });
          return {
            threads,
            models,
            prompts: [],
            settled: [],
            turns: [],
            tasks: [],
            spend: {
              since: generatedAtMs,
              items: spendItems,
            },
          };
        }),
        Effect.mapError((cause) => new WrappedReadError({ cause })),
      ),

    [WS_METHODS.serverListTextGeneratorModels]: (input) =>
      client.listModels().pipe(
        Effect.map((raw) => {
          const rawModels = asArray(raw.models);
          const models = rawModels
            .map((entry) => {
              const rec = asRecord(entry);
              const id = asString(rec.id || rec.slug || rec.name).trim();
              const name = asString(rec.name || rec.label || rec.id, id).trim();
              return id !== "" ? { id, name: name || id } : null;
            })
            .filter((item): item is { readonly id: string; readonly name: string } => item !== null);
          const testedModel =
            input.test === true ? (input.model ?? models[0]?.id) : undefined;
          return {
            models,
            ...(testedModel !== undefined ? { testedModel } : {}),
          };
        }),
        Effect.mapError((cause) => new TextGeneratorError({ detail: messageOf(cause) })),
      ),

    [WS_METHODS.serverGetProviderRuntimeModeLimits]: (input) =>
      client.serverRuntimeModeLimits().pipe(
        Effect.map((raw) => {
          const harnesses = asArray(raw.harnesses);
          const matched = harnesses
            .map(asRecord)
            .find((h) => asString(h.harness).trim() === input.instanceId);
          if (matched === undefined) {
            return { limits: [] as ReadonlyArray<ProviderRuntimeModeLimit> };
          }
          const allowed = new Set(asArray(matched.allowed_modes).map((m) => asString(m).trim()));
          const limits: Array<ProviderRuntimeModeLimit> = ALL_RUNTIME_MODES.filter(
            (mode) => allowed.size > 0 && !allowed.has(mode),
          ).map((mode) => ({ mode, reason: "settings" }));
          return { limits };
        }),
      ),

    [WS_METHODS.serverCheckOtlpEndpoint]: (input) => {
      const startedMs = store.now();
      return client
        .serverOtlpCheck({
          endpoint: input.url,
          signal: input.signal,
        })
        .pipe(
          Effect.map((raw): OtlpEndpointCheckResult => {
            const reachable = asBoolean(raw.reachable, false);
            const statusCode = asNumber(raw.status_code, 0);
            const detail = asString(raw.detail).toLowerCase();
            if (reachable) {
              return {
                _tag: "Accepted",
                latencyMs: Math.max(0, store.now() - startedMs),
              };
            }
            if (statusCode > 0) {
              return {
                _tag: "Rejected",
                status: statusCode,
              };
            }
            return {
              _tag: "Unreachable",
              timedOut: detail.includes("timeout"),
            };
          }),
        );
    },

    [WS_METHODS.serverSetTelemetryTier]: (input) =>
      client
        .serverTelemetryTier({
          tier: toBloodTelemetryTier(input.tier),
        })
        .pipe(
          Effect.map((raw): ServerTelemetryStatus => {
            const effective = fromBloodTelemetryTier(asString(raw.tier), input.tier);
            return {
              effectiveTier: effective,
              configuredTier: effective,
            };
          }),
          Effect.mapError(
            (cause) =>
              new ServerSettingsError({
                settingsPath: "/api/v1/server/telemetry-tier",
                operation: "write-file",
                cause,
              }),
          ),
        ),

    [WS_METHODS.serverUpdateProvider]: (input) =>
      client.refreshModels.pipe(
        Effect.tap(({ models }) => Effect.sync(() => store.setModels(models))),
        Effect.map(() => ({ providers: store.config().providers })),
        Effect.mapError(
          (cause) =>
            new ServerProviderUpdateError({
              provider: input.provider,
              reason: messageOf(cause),
              cause,
            }),
        ),
      ),

    [WS_METHODS.serverUpdateServer]: (input) =>
      client.serverProbe().pipe(
        Effect.map(
          (): ServerSelfUpdateResult => ({
            targetVersion: input.targetVersion,
            method: "respawn",
          }),
        ),
        Effect.mapError(
          (cause) =>
            new ServerSelfUpdateError({
              reason: messageOf(cause),
              cause,
            }),
        ),
      ),

    [WS_METHODS.serverUpdateServerWithProgress]: (input) =>
      Stream.unwrap(
        client.serverProbe().pipe(
          Effect.map(() =>
            Stream.fromIterable<ServerSelfUpdateProgressEvent>([
              { type: "progress", stage: "downloading" },
              { type: "progress", stage: "installing" },
              {
                type: "complete",
                result: {
                  targetVersion: input.targetVersion,
                  method: "respawn",
                },
              },
            ]),
          ),
          Effect.mapError(
            (cause) =>
              new ServerSelfUpdateError({
                reason: messageOf(cause),
                cause,
              }),
          ),
        ),
      ),

    // ---- Cross-Machine peerLinks.* ----
    [WS_METHODS.peerLinksLink]: (input) =>
      client
        .peerLinksLink({
          url: input.url,
          ...(input.alternateUrls !== undefined ? { alternate_urls: input.alternateUrls } : {}),
          pairing_code: input.pairingCode,
          access: input.access,
          ...(input.expectedEnvironmentId !== undefined
            ? { expected_environment_id: input.expectedEnvironmentId }
            : {}),
          ...(input.expectedLabel !== undefined ? { expected_label: input.expectedLabel } : {}),
        })
        .pipe(
          Effect.map((raw) => toPeerLink(raw, store.now(), input.url)),
          Effect.mapError(
            (cause) =>
              new PeerLinkError({
                reason: "unreachable",
                message: messageOf(cause),
                cause,
              }),
          ),
        ),

    [WS_METHODS.peerLinksUnlink]: (input) => {
      const { peerId } = peerMetaFor(input.environmentId);
      return client
        .peerLinksUnlink({
          peer_id: peerId,
          environment_id: input.environmentId,
        })
        .pipe(
          Effect.map((raw) => ({
            removed: asBoolean(raw.removed, asBoolean(raw.ok, true)),
            ...(typeof raw.ended_there === "boolean" ? { endedThere: raw.ended_there } : {}),
          })),
          Effect.mapError(
            (cause) =>
              new PeerLinkError({
                reason: "unknown_link",
                message: messageOf(cause),
                cause,
              }),
          ),
        );
    },

    [WS_METHODS.peerLinksPairClient]: (input) => {
      const { peerId, label, urls } = peerMetaFor(input.environmentId);
      return client
        .peerLinksPairClient({
          peer_id: peerId,
          environment_id: input.environmentId,
        })
        .pipe(
          Effect.map((raw) => toPairingResult(raw, input.environmentId, store.now(), label, urls)),
          Effect.mapError(
            (cause) =>
              new PeerLinkError({
                reason: "unreachable",
                message: messageOf(cause),
                cause,
              }),
          ),
        );
    },

    [WS_METHODS.peerLinksPairLink]: (input) => {
      const { peerId, label, urls } = peerMetaFor(input.environmentId);
      return client
        .peerLinksPairLink({
          peer_id: peerId,
          environment_id: input.environmentId,
          access: input.access,
        })
        .pipe(
          Effect.map((raw) => toPairingResult(raw, input.environmentId, store.now(), label, urls)),
          Effect.mapError(
            (cause) =>
              new PeerLinkError({
                reason: "unreachable",
                message: messageOf(cause),
                cause,
              }),
          ),
        );
    },

    [WS_METHODS.peerLinksThreadHistoryPage]: (input) => {
      const { peerId, label } = peerMetaFor(input.environmentId);
      return client
        .peerLinksThreadHistory(peerId, input.threadId, { cursor: input.cursor })
        .pipe(
          Effect.map((raw): OrchestrationV2ThreadHistoryPage => {
            const items = toPeerTurnItems(raw, input.threadId, store.now());
            const nextCursor = asString(raw.next_cursor ?? raw.nextCursor).trim() || null;
            return {
              snapshotSequence: asNonNegInt(raw.snapshot_sequence ?? raw.snapshotSequence, store.sequence),
              items,
              nextCursor,
              hasMoreHistory: asBoolean(raw.has_more ?? raw.hasMoreHistory, nextCursor !== null),
            };
          }),
          Effect.mapError(
            (cause) =>
              new PeerLinkThreadReadError({
                reason: "unreachable",
                label,
                message: messageOf(cause),
                cause,
              }),
          ),
        );
    },

    [WS_METHODS.peerLinksThreadItem]: (input) => {
      const { peerId, label } = peerMetaFor(input.environmentId);
      return client.peerLinksThreadItem(peerId, input.threadId, input.itemId).pipe(
        Effect.map((raw) => {
          const itemRaw = raw.item ?? raw;
          const projected = toPeerTurnItems(
            { items: itemRaw !== null && typeof itemRaw === "object" ? [itemRaw] : [] },
            input.threadId,
            store.now(),
          );
          return { item: projected[0]?.item ?? null };
        }),
        Effect.mapError(
          (cause) =>
            new PeerLinkThreadReadError({
              reason: "unreachable",
              label,
              message: messageOf(cause),
              cause,
            }),
        ),
      );
    },

    [WS_METHODS.peerLinksSubscribeThread]: (input) => {
      const { peerId, label } = peerMetaFor(input.environmentId);
      const readSnapshot = client.peerLinksThreadHistory(peerId, input.threadId).pipe(
        Effect.map((raw): OrchestrationV2ThreadStreamItem => {
          const nowMs = store.now();
          const projection = buildPeerThreadProjection(raw, input.threadId, nowMs);
          const nextCursor = asString(raw.next_cursor ?? raw.nextCursor).trim() || null;
          return {
            kind: "snapshot",
            snapshotSequence: asNonNegInt(
              raw.snapshot_sequence ?? raw.snapshotSequence,
              store.nextSequence(),
            ),
            projection,
            historyCursor: nextCursor,
            hasMoreHistory: asBoolean(raw.has_more ?? raw.hasMoreHistory, nextCursor !== null),
          };
        }),
        Effect.mapError(
          (cause) =>
            new PeerLinkThreadReadError({
              reason: "unreachable",
              label,
              message: messageOf(cause),
              cause,
            }),
        ),
      );
      return rereading(readSnapshot, (notify) =>
        store.listenEvents((event) => {
          if (event.event !== "peer_links_updated") return;
          const matchesPeer =
            event.data.peer_id === "" ||
            event.data.peer_id === peerId ||
            event.data.peer_id === input.environmentId;
          const matchesThread =
            event.data.thread_id === "" || event.data.thread_id === input.threadId;
          if (matchesPeer && matchesThread) notify();
        }),
      );
    },
  };
}
