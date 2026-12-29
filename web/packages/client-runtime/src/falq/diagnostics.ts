/**
 * Diagnostics, Usage, Resource Telemetry, Secrets Check, Keybindings, Triage,
 * Storage Cleanup, Home Widgets, Chat Attachments, and MCP Apps RPC handlers.
 */
import { HomeWidgetId, ThreadId } from "@falq/contracts/baseSchemas";
import {
  type ChatAttachment,
  PersistChatAttachmentsError,
} from "@falq/contracts/chatAttachment";
import {
  type HomeWidget,
  HomeWidgetError,
  type HomeWidgetListResult,
} from "@falq/contracts/homeWidget";
import {
  type KeybindingShortcut,
  KeybindingsConfigError,
  type ResolvedKeybindingRule,
} from "@falq/contracts/keybindings";
import { McpAppRequestError } from "@falq/contracts/mcpApps";
import type {
  HostResourcesSnapshot,
  ResourceTelemetryAggregate,
  ResourceTelemetryHealth,
  ResourceTelemetryHistory,
  ResourceTelemetryRetryResult,
  ResourceTelemetrySnapshot,
} from "@falq/contracts/resourceTelemetry";
import { WS_METHODS } from "@falq/contracts/rpc";
import {
  ServerPrepareTriageError,
  type ServerProcessDiagnosticsResult,
  type ServerTraceDiagnosticsLogEvent,
  type ServerTraceDiagnosticsResult,
  type ServerTraceDiagnosticsSpanOccurrence,
  type ServerTraceDiagnosticsSpanSummary,
} from "@falq/contracts/server";
import {
  ServerSettingsError,
  type StorageCleanupReport,
  type StorageCleanupReportEntry,
} from "@falq/contracts/settings";
import type { SecretSourceCheckResult } from "@falq/contracts/settingsSecretValue";
import {
  USAGE_CONTRACT_VERSION,
  type UsageBucket,
  UsageDay,
  type UsagePricing,
  type UsageProviderKind,
  UsageReadError,
  type UsageSummary,
} from "@falq/contracts/usage";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@falq/shared/keybindings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import type { FalqClient } from "./client.ts";
import { type Handlers, listening } from "./rpc.ts";
import type { FalqStore } from "./store.ts";

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const asString = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const asNumber = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value)
    ? value
    : typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))
      ? Number(value)
      : fallback;

const asNonNegInt = (value: unknown, fallback = 0): number =>
  Math.max(0, Math.floor(asNumber(value, fallback)));

const toUtc = (ms: number): DateTime.Utc => DateTime.makeUnsafe(Math.max(0, ms));

const USAGE_PROVIDERS: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
  "githubCopilot",
]);

function normalizeUsageProvider(raw: unknown): UsageProviderKind {
  const s = asString(raw, "claude").trim();
  return USAGE_PROVIDERS.has(s) ? (s as UsageProviderKind) : "claude";
}

function parseShortcutString(raw: string): KeybindingShortcut {
  const parts = raw
    .split("+")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  let metaKey = false;
  let ctrlKey = false;
  let shiftKey = false;
  let altKey = false;
  let modKey = false;
  let key = raw.trim() || " ";
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i]!;
    const lower = token.toLowerCase();
    if (i < parts.length - 1) {
      if (lower === "mod" || lower === "cmdorctrl") modKey = true;
      else if (lower === "meta" || lower === "cmd" || lower === "super") metaKey = true;
      else if (lower === "ctrl" || lower === "control") ctrlKey = true;
      else if (lower === "shift") shiftKey = true;
      else if (lower === "alt" || lower === "option") altKey = true;
    } else {
      key = lower === "space" ? " " : token;
    }
  }
  return { key, metaKey, ctrlKey, shiftKey, altKey, modKey };
}

function parseDataUrl(dataUrl: string): { readonly mimeType: string; readonly base64: string } {
  const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(dataUrl);
  if (match === null) {
    return { mimeType: "application/octet-stream", base64: dataUrl };
  }
  return {
    mimeType: match[1]?.trim() || "application/octet-stream",
    base64: match[2] ?? "",
  };
}

function mapPressureToTelemetry(
  raw: Record<string, unknown>,
  nowMs: number,
  sampleIntervalMs: number,
): ResourceTelemetrySnapshot {
  const readAt = toUtc(nowMs);
  const cpu = asRecord(raw.cpu);
  const memTotalBytes = asNonNegInt(raw.mem_total_kib) * 1024;
  const memAvailableBytes = asNonNegInt(raw.mem_available_kib) * 1024;
  const usedBytes = Math.max(0, memTotalBytes - memAvailableBytes);
  const cpuPercent = asNumber(cpu.some_avg10, 0);
  const level = asString(raw.level, "ok");

  const emptyAgg: ResourceTelemetryAggregate = {
    processCount: 0,
    currentCpuPercent: 0,
    cpuTimeMs: 0,
    currentRssBytes: 0,
    peakRssBytes: 0,
    ioReadBytes: 0,
    ioWriteBytes: 0,
    ioReadBytesPerSecond: 0,
    ioWriteBytesPerSecond: 0,
    processStarts: 0,
    processExits: 0,
  };
  const backendAgg: ResourceTelemetryAggregate = {
    ...emptyAgg,
    processCount: 1,
    currentCpuPercent: cpuPercent,
    currentRssBytes: usedBytes,
    peakRssBytes: usedBytes,
  };
  const health: ResourceTelemetryHealth = {
    native: {
      status: raw.available === false ? "unavailable" : "healthy",
      lastSampleAt: Option.some(readAt),
      lastError: Option.none(),
    },
    desktop: {
      status: "unavailable",
      lastSampleAt: Option.none(),
      lastError: Option.none(),
    },
    sidecarVersion: Option.some("falq-blood"),
    sidecarPid: Option.none(),
    restartCount: 0,
    collectionDurationMicros: 0,
    scannedProcessCount: 1,
    retainedProcessCount: 1,
    inaccessibleProcessCount: 0,
  };
  return {
    readAt,
    sampleIntervalMs,
    processes: [],
    groups: {
      backend: backendAgg,
      electron: emptyAgg,
      monitor: emptyAgg,
      allT3: backendAgg,
    },
    power: {
      source: "node-linux",
      idle: "false",
      idleSeconds: null,
      locked: "false",
      suspended: false,
      onBattery: "unknown",
      lowPowerMode: "unknown",
      thermalState: level === "critical" ? "critical" : level === "warn" ? "serious" : "nominal",
      stale: raw.available === false,
      updatedAt: readAt,
    },
    speedLimitPercent: Option.none(),
    attribution: { readAt, entries: [] },
    health,
  };
}

function mapPressureToHostResources(
  raw: Record<string, unknown>,
  nowMs: number,
): HostResourcesSnapshot {
  const cpu = asRecord(raw.cpu);
  const cpuPct = asNumber(cpu.some_avg10, 0);
  const cpuUtilization = Math.max(0, Math.min(1, cpuPct / 100));
  const totalMemoryBytes = asNonNegInt(raw.mem_total_kib) * 1024;
  const availableMemoryBytes = asNonNegInt(raw.mem_available_kib) * 1024;
  return {
    sampledAt: Math.max(0, Math.floor(nowMs)),
    cpuUtilization: raw.available === false ? null : cpuUtilization,
    cpuCount: Math.max(1, asNonNegInt(raw.cpu_count, 1)),
    availableMemoryBytes,
    totalMemoryBytes,
  };
}

function mapStorageCleanupReport(
  raw: Record<string, unknown>,
  nowIso: string,
): StorageCleanupReport {
  const entries: StorageCleanupReportEntry[] = asArray(raw.entries).map((item) => {
    const rec = asRecord(item);
    const kindRaw = asString(rec.kind, "worktree");
    const kind: StorageCleanupReportEntry["kind"] =
      kindRaw === "browser-artifacts" || kindRaw === "logs" ? kindRaw : "worktree";
    const outcomeRaw = asString(rec.outcome, "kept");
    const outcome: StorageCleanupReportEntry["outcome"] =
      outcomeRaw === "removed" || outcomeRaw === "failed" ? outcomeRaw : "kept";
    const threadIdStr = asString(rec.threadId ?? rec.thread_id);
    return {
      kind,
      outcome,
      reason: asString(rec.reason, ""),
      path: typeof rec.path === "string" ? rec.path : null,
      projectPath:
        typeof (rec.projectPath ?? rec.project_path) === "string"
          ? String(rec.projectPath ?? rec.project_path)
          : null,
      threadId: threadIdStr ? ThreadId.make(threadIdStr) : null,
      threadTitle:
        typeof (rec.threadTitle ?? rec.thread_title) === "string"
          ? String(rec.threadTitle ?? rec.thread_title)
          : null,
      bytes: typeof rec.bytes === "number" ? rec.bytes : null,
      files: typeof rec.files === "number" ? rec.files : null,
      ...(typeof (rec.bytesFreed ?? rec.bytes_freed) === "number"
        ? { bytesFreed: Number(rec.bytesFreed ?? rec.bytes_freed) }
        : {}),
    };
  });
  const countsRec = asRecord(raw.counts);
  const removed = asNonNegInt(
    countsRec.removed ??
      raw.pruned_items ??
      entries.filter((e) => e.outcome === "removed").length,
  );
  const kept = asNonNegInt(
    countsRec.kept ?? raw.stale_items ?? entries.filter((e) => e.outcome === "kept").length,
  );
  const failed = asNonNegInt(
    countsRec.failed ?? entries.filter((e) => e.outcome === "failed").length,
  );
  return {
    trigger: raw.trigger === "automatic" ? "automatic" : "manual",
    startedAt: asString(raw.startedAt ?? raw.started_at, nowIso),
    finishedAt: asString(raw.finishedAt ?? raw.finished_at, nowIso),
    entries,
    counts: { removed, kept, failed },
    omittedCount: asNonNegInt(raw.omittedCount ?? raw.omitted_count, 0),
    bytesFreed: asNumber(
      raw.bytesFreed ?? raw.bytes_freed ?? raw.reclaimed_bytes ?? raw.wal_reclaimed_bytes,
      0,
    ),
  };
}

function mapHomeWidget(raw: unknown, nowIso: string): HomeWidget | null {
  const rec = asRecord(raw);
  const id = asString(rec.id).trim();
  const title = asString(rec.title).trim();
  if (!id || !title) return null;
  const threadIdStr = asString(rec.threadId ?? rec.thread_id).trim();
  return {
    id: HomeWidgetId.make(id),
    title,
    elements: asArray(rec.elements) as HomeWidget["elements"],
    ...(threadIdStr ? { threadId: ThreadId.make(threadIdStr) } : {}),
    createdAt: asString(rec.createdAt ?? rec.created_at, nowIso),
    updatedAt: asString(rec.updatedAt ?? rec.updated_at, nowIso),
  };
}

function parsePrometheusMetrics(text: string): ReadonlyMap<string, number> {
  const map = new Map<string, number>();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const spaceIdx = trimmed.lastIndexOf(" ");
    if (spaceIdx <= 0) continue;
    const name = trimmed.slice(0, spaceIdx).trim();
    const val = Number(trimmed.slice(spaceIdx + 1).trim());
    if (Number.isFinite(val)) map.set(name, val);
  }
  return map;
}

export function diagnosticsHandlers(context: {
  readonly client: FalqClient;
  readonly store: FalqStore;
  readonly resourcePollIntervalMs?: number;
}): Handlers {
  const { client, store } = context;
  const resourcePollIntervalMs = context.resourcePollIntervalMs ?? 5_000;

  let keybindings: Array<ResolvedKeybindingRule> = [...DEFAULT_RESOLVED_KEYBINDINGS];
  const widgetListeners = new Set<(result: HomeWidgetListResult) => void>();
  const cleanupListeners = new Set<(report: StorageCleanupReport | null) => void>();

  const broadcastWidgets = Effect.fnUntraced(function* () {
    const raw = yield* client.homeWidgetsList().pipe(Effect.orElseSucceed(() => ({ widgets: [] })));
    const nowIso = new Date(store.now()).toISOString();
    const widgets = asArray(raw.widgets)
      .map((w) => mapHomeWidget(w, nowIso))
      .filter((w): w is HomeWidget => w !== null);
    const result: HomeWidgetListResult = { widgets };
    for (const emit of widgetListeners) emit(result);
    return result;
  });

  return {
    // ---- Usage & Billing ----
    [WS_METHODS.serverGetUsageSummary]: (input) =>
      client.usage().pipe(
        Effect.map((raw): UsageSummary => {
          const startedAt = store.now();
          const readAt = new Date(startedAt).toISOString();
          const rawBuckets = asArray(raw.buckets);
          let buckets: Array<UsageBucket>;
          if (rawBuckets.length > 0) {
            buckets = rawBuckets.map((entry) => {
              const b = asRecord(entry);
              const totals = asRecord(b.totals);
              const dayStr = asString(b.day, input.untilDay);
              return {
                day: UsageDay.make(/^\d{4}-\d{2}-\d{2}$/.test(dayStr) ? dayStr : input.untilDay),
                provider: normalizeUsageProvider(b.provider),
                model: asString(b.model, "default").trim() || "default",
                totals: {
                  uncachedInputTokens: asNonNegInt(
                    totals.uncachedInputTokens ?? b.input_tokens,
                  ),
                  cachedInputTokens: asNonNegInt(
                    totals.cachedInputTokens ?? b.cache_read_tokens,
                  ),
                  cacheCreationTokens: asNonNegInt(
                    totals.cacheCreationTokens ?? b.cache_creation_tokens,
                  ),
                  outputTokens: asNonNegInt(totals.outputTokens ?? b.output_tokens),
                  reasoningTokens: asNonNegInt(totals.reasoningTokens ?? b.reasoning_tokens),
                },
                costUsd: asNumber(b.costUsd ?? b.cost_usd, 0),
                cacheSavingsUsd: asNumber(b.cacheSavingsUsd ?? b.cache_savings_usd, 0),
                costSource:
                  b.costSource === "providerReported" || b.costSource === "unpriced"
                    ? b.costSource
                    : "modelPriced",
                records: asNonNegInt(b.records, 1),
                unpricedRecords: asNonNegInt(b.unpricedRecords, 0),
                sessions: asNonNegInt(b.sessions, 1),
              };
            });
          } else {
            const inputTokens = asNonNegInt(raw.input_tokens);
            const outputTokens = asNonNegInt(raw.output_tokens);
            const cacheReadTokens = asNonNegInt(raw.cache_read_tokens);
            const costUsd = asNumber(raw.cost_usd, 0);
            const hasAny =
              inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0 || costUsd > 0;
            buckets = hasAny
              ? [
                  {
                    day: input.untilDay,
                    provider: "claude",
                    model: asString(raw.model, "falq-aggregate").trim() || "falq-aggregate",
                    totals: {
                      uncachedInputTokens: inputTokens,
                      cachedInputTokens: cacheReadTokens,
                      cacheCreationTokens: 0,
                      outputTokens,
                      reasoningTokens: 0,
                    },
                    costUsd,
                    cacheSavingsUsd: 0,
                    costSource: costUsd > 0 ? "providerReported" : "unpriced",
                    records: 1,
                    unpricedRecords: costUsd > 0 ? 0 : 1,
                    sessions: 1,
                  },
                ]
              : [];
          }

          return {
            contractVersion: USAGE_CONTRACT_VERSION,
            readAt,
            timeZone: input.timeZone,
            sinceDay: input.sinceDay,
            untilDay: input.untilDay,
            buckets,
            sources: [
              {
                fingerprint: {
                  hostId: store.config().environment.environmentId,
                  provider: "claude",
                  resolvedHomePath: "/api/v1/usage",
                  volumeId: "falq-store",
                },
                status: "ok",
                scannedFiles: buckets.length,
                skippedFiles: 0,
                malformedRecords: 0,
                distinctSessions: buckets.reduce((sum, b) => sum + b.sessions, 0),
                message: null,
              },
            ],
            pricing: {
              status: "fresh",
              source: "falq-blood",
              fetchedAt: readAt,
              knownModels: Math.max(1, buckets.length),
            },
            scanDurationMs: 0,
          };
        }),
        Effect.mapError(
          (cause) =>
            new UsageReadError({
              reason: "scanFailed",
              detail: cause.message || "Could not read Falq usage summary.",
              cause,
            }),
        ),
      ),

    [WS_METHODS.serverRefreshUsageRates]: () =>
      client.usage().pipe(
        Effect.map((raw): UsagePricing => ({
          status: "fresh",
          source: asString(raw.pricing_source, "falq-blood").trim() || "falq-blood",
          fetchedAt: new Date(store.now()).toISOString(),
          knownModels: asNonNegInt(raw.known_models, 1),
        })),
        Effect.orElseSucceed(
          (): UsagePricing => ({
            status: "unavailable",
            source: "falq-blood",
            fetchedAt: null,
            knownModels: 0,
          }),
        ),
      ),

    // ---- Resource Telemetry, Host Resources, Traces & Process Diagnostics ----
    [WS_METHODS.subscribeResourceTelemetry]: () => {
      const fetchAndCache = client.systemPressure().pipe(
        Effect.tap((raw) => Effect.sync(() => store.setSystemPressure(raw))),
        Effect.map((raw) => mapPressureToTelemetry(raw, store.now(), resourcePollIntervalMs)),
      );
      const livePushes = listening<ResourceTelemetrySnapshot>((emit) =>
        store.listenSystemPressure((raw) =>
          emit(mapPressureToTelemetry(raw, store.now(), resourcePollIntervalMs)),
        ),
      );
      // Only poll when `/ws` is disconnected; while `/ws` is live, `system_pressure_updated`
      // pushes drive updates instantaneously with zero redundant HTTP polling.
      const fallbackPoll = Stream.fromSchedule(
        Schedule.spaced(`${resourcePollIntervalMs} millis`),
      ).pipe(
        Stream.filter(() => !store.isSocketConnected),
        Stream.mapEffect(() => fetchAndCache),
      );
      const initial = Stream.fromEffect(
        Effect.suspend(() => {
          const cached = store.systemPressure();
          if (cached !== null) {
            return Effect.succeed(
              mapPressureToTelemetry(cached, store.now(), resourcePollIntervalMs),
            );
          }
          return fetchAndCache;
        }),
      );
      return Stream.concat(initial, Stream.merge(livePushes, fallbackPoll));
    },

    [WS_METHODS.serverGetHostResources]: () =>
      Effect.suspend(() => {
        const cached = store.systemPressure();
        if (cached !== null && store.isSocketConnected) {
          return Effect.succeed(mapPressureToHostResources(cached, store.now()));
        }
        return client.systemPressure().pipe(
          Effect.tap((raw) => Effect.sync(() => store.setSystemPressure(raw))),
          Effect.map((raw) => mapPressureToHostResources(raw, store.now())),
        );
      }),

    [WS_METHODS.serverGetResourceTelemetryHistory]: (input) =>
      client.systemPressure().pipe(
        Effect.map((raw): ResourceTelemetryHistory => {
          const nowMs = store.now();
          const snapshot = mapPressureToTelemetry(raw, nowMs, resourcePollIntervalMs);
          const cpuPct = snapshot.groups.backend.currentCpuPercent;
          const rssBytes = snapshot.groups.backend.currentRssBytes;
          return {
            readAt: snapshot.readAt,
            windowMs: input.windowMs,
            bucketMs: input.bucketMs,
            sampleIntervalMs: resourcePollIntervalMs,
            retainedSampleCount: 1,
            buckets: [
              {
                startedAt: toUtc(Math.max(0, nowMs - input.bucketMs)),
                endedAt: snapshot.readAt,
                avgCpuPercent: cpuPct,
                maxCpuPercent: cpuPct,
                maxRssBytes: rssBytes,
                ioReadBytes: 0,
                ioWriteBytes: 0,
                maxProcessCount: 1,
              },
            ],
            topProcesses: [],
            health: snapshot.health,
          };
        }),
      ),

    [WS_METHODS.serverRetryResourceTelemetry]: () =>
      client.systemPressure().pipe(
        Effect.map((raw): ResourceTelemetryRetryResult => ({
          accepted: true,
          snapshot: mapPressureToTelemetry(raw, store.now(), resourcePollIntervalMs),
        })),
      ),

    [WS_METHODS.serverGetTraceDiagnostics]: () =>
      Effect.all({
        traces: client.traces().pipe(Effect.orElseSucceed(() => ({ spans: [] }))),
        logs: client.logs(100).pipe(Effect.orElseSucceed(() => ({ logs: [] }))),
        extErrors: client.extensionErrors({ limit: 50 }).pipe(Effect.orElseSucceed(() => ({ errors: [] }))),
      }).pipe(
        Effect.map(({ traces, logs, extErrors }): ServerTraceDiagnosticsResult => {
          const nowMs = store.now();
          const readAt = toUtc(nowMs);
          const spans = asArray(asRecord(traces).spans).map(asRecord);
          const logRows = asArray(asRecord(logs).logs).map(asRecord);
          const extErrRows = asArray(asRecord(extErrors).errors).map(asRecord);

          const byName = new Map<
            string,
            { count: number; failureCount: number; totalMs: number; maxMs: number }
          >();
          const slowest: Array<ServerTraceDiagnosticsSpanOccurrence> = [];
          let failureCount = 0;
          let slowSpanCount = 0;
          const slowThresholdMs = 500;

          for (const span of spans) {
            const name = asString(span.name, "span").trim() || "span";
            const durationMs = asNumber(span.duration_ms ?? span.durationMs, 0);
            const failed =
              span.ok === false ||
              asString(span.status).toLowerCase() === "error" ||
              asString(span.error).trim() !== "";
            if (failed) failureCount += 1;
            if (durationMs >= slowThresholdMs) slowSpanCount += 1;

            const prev = byName.get(name) ?? { count: 0, failureCount: 0, totalMs: 0, maxMs: 0 };
            prev.count += 1;
            if (failed) prev.failureCount += 1;
            prev.totalMs += durationMs;
            if (durationMs > prev.maxMs) prev.maxMs = durationMs;
            byName.set(name, prev);

            const endedAtMs = asNumber(span.ended_at_ms ?? span.timestamp_ms, nowMs);
            slowest.push({
              name,
              durationMs,
              endedAt: toUtc(endedAtMs),
              traceId: asString(span.trace_id ?? span.traceId, "trace").trim() || "trace",
              spanId: asString(span.span_id ?? span.spanId, "span").trim() || "span",
            });
          }

          const topSpansByCount: Array<ServerTraceDiagnosticsSpanSummary> = Array.from(
            byName.entries(),
          )
            .map(([name, agg]) => ({
              name,
              count: agg.count,
              failureCount: agg.failureCount,
              totalDurationMs: agg.totalMs,
              averageDurationMs: agg.count > 0 ? agg.totalMs / agg.count : 0,
              maxDurationMs: agg.maxMs,
            }))
            .sort((a, b) => b.count - a.count)
            .slice(0, 20);

          slowest.sort((a, b) => b.durationMs - a.durationMs);

          const logLevelCounts: Record<string, number> = {};
          const warnAndErrLogs: Array<ServerTraceDiagnosticsLogEvent> = [];
          for (const row of logRows) {
            const level = asString(row.level, "info").trim().toLowerCase() || "info";
            logLevelCounts[level] = (logLevelCounts[level] ?? 0) + 1;
            if (level === "warn" || level === "warning" || level === "error" || level === "fatal") {
              warnAndErrLogs.push({
                spanName: asString(row.target ?? row.span_name, "falq").trim() || "falq",
                level,
                message: asString(row.message ?? row.msg, "(empty)").trim() || "(empty)",
                seenAt: toUtc(asNumber(row.timestamp_ms ?? row.at_ms, nowMs)),
                traceId: asString(row.trace_id, "log").trim() || "log",
                spanId: asString(row.span_id, "log").trim() || "log",
              });
            }
          }
          for (const err of extErrRows) {
            logLevelCounts.error = (logLevelCounts.error ?? 0) + 1;
            failureCount += 1;
            warnAndErrLogs.push({
              spanName: `ext:${asString(err.ext_id ?? err.extension_id, "unknown").trim() || "unknown"}`,
              level: "error",
              message: asString(err.message ?? err.error, "Extension error").trim() || "Extension error",
              seenAt: toUtc(asNumber(err.timestamp_ms ?? err.at_ms, nowMs)),
              traceId: "extensions",
              spanId: "errors",
            });
          }

          return {
            traceFilePath: "/api/v1/traces",
            scannedFilePaths: ["/api/v1/traces", "/api/v1/logs", "/api/v1/extensions/errors"],
            readAt,
            recordCount: spans.length + logRows.length + extErrRows.length,
            parseErrorCount: 0,
            firstSpanAt: spans.length > 0 ? Option.some(readAt) : Option.none(),
            lastSpanAt: spans.length > 0 ? Option.some(readAt) : Option.none(),
            failureCount,
            interruptionCount: 0,
            slowSpanThresholdMs: slowThresholdMs,
            slowSpanCount,
            logLevelCounts,
            topSpansByCount,
            slowestSpans: slowest.slice(0, 20),
            commonFailures: [],
            latestFailures: [],
            latestWarningAndErrorLogs: warnAndErrLogs.slice(-50),
            partialFailure: Option.none(),
            error: Option.none(),
          };
        }),
      ),

    [WS_METHODS.serverGetProcessDiagnostics]: () =>
      Effect.all({
        metrics: client.metricsText().pipe(Effect.orElseSucceed(() => "")),
        pressure: client.systemPressure().pipe(Effect.orElseSucceed(() => ({}))),
      }).pipe(
        Effect.map(({ metrics, pressure }): ServerProcessDiagnosticsResult => {
          const nowMs = store.now();
          const parsed = parsePrometheusMetrics(metrics);
          const pressureRec = asRecord(pressure);
          const rssBytes =
            asNonNegInt(parsed.get("process_resident_memory_bytes")) ||
            Math.max(
              0,
              (asNonNegInt(pressureRec.mem_total_kib) - asNonNegInt(pressureRec.mem_available_kib)) *
                1024,
            );
          const cpuPct = asNumber(asRecord(pressureRec.cpu).some_avg10, 0);
          return {
            serverPid: 1,
            readAt: toUtc(nowMs),
            processCount: 1,
            totalRssBytes: rssBytes,
            totalCpuPercent: cpuPct,
            processes: [
              {
                pid: 1,
                startTimeMs: 0,
                ppid: 0,
                pgid: Option.none(),
                status: "running",
                cpuPercent: cpuPct,
                rssBytes,
                elapsed: "0s",
                command: "falq",
                name: "falq",
                depth: 0,
                childPids: [],
              },
            ],
            error: Option.none(),
          };
        }),
      ),

    // ---- Secrets Check (1Password + Vault) ----
    [WS_METHODS.serverCheckSecretSource]: ({ source }) =>
      client
        .checkSecretSource({ provider: source.provider, reference: source.reference })
        .pipe(
          Effect.map((raw): SecretSourceCheckResult => {
            if (raw.ok === true || raw.resolved === true || raw._tag === "Resolved") {
              return { _tag: "Resolved" };
            }
            const detail =
              asString(raw.detail ?? raw.error ?? raw.message).trim() ||
              `Secret reference ${source.reference} could not be resolved.`;
            return { _tag: "Failed", detail };
          }),
          Effect.catch((error) =>
            Effect.succeed<SecretSourceCheckResult>({
              _tag: "Failed",
              detail: error.message || "Secret check failed.",
            }),
          ),
        ),

    // ---- Keybindings (persisted via PATCH /api/v1/settings) ----
    [WS_METHODS.serverUpsertKeybinding]: Effect.fnUntraced(function* (input) {
      const rule: ResolvedKeybindingRule = {
        command: input.command,
        shortcut: parseShortcutString(input.key),
      };
      const next = keybindings.filter(
        (existing) =>
          existing.command !== input.command &&
          (input.replace === undefined || existing.command !== input.replace.command),
      );
      next.push(rule);
      yield* client.patchSettings({ keybindings: next }).pipe(
        Effect.mapError(
          (cause) =>
            new KeybindingsConfigError({
              configPath: "keybindings.json",
              detail: cause.message || "Could not persist keybindings.",
              cause,
            }),
        ),
      );
      keybindings = next;
      return { keybindings: [...keybindings], issues: [] };
    }),

    [WS_METHODS.serverRemoveKeybinding]: Effect.fnUntraced(function* (input) {
      const next = keybindings.filter((existing) => existing.command !== input.command);
      yield* client.patchSettings({ keybindings: next }).pipe(
        Effect.mapError(
          (cause) =>
            new KeybindingsConfigError({
              configPath: "keybindings.json",
              detail: cause.message || "Could not remove keybinding.",
              cause,
            }),
        ),
      );
      keybindings = next;
      return { keybindings: [...keybindings], issues: [] };
    }),

    // ---- Triage Inbox ----
    [WS_METHODS.serverPrepareTriage]: (input) =>
      client
        .triage({
          ...(input.client.label ? { client: input.client.label } : {}),
          ...(input.client.surface ? { surface: input.client.surface } : {}),
        })
        .pipe(
          Effect.map((raw) => {
            const rec = asRecord(raw);
            const prompt = asString(rec.prompt);
            if (prompt !== "") return { prompt };
            const items = asArray(rec.items ?? rec.entries);
            return {
              prompt:
                items.length > 0
                  ? `Triage inbox (${items.length} items):\n${items
                      .map((item) => {
                        const entry = asRecord(item);
                        return `- ${asString(entry.title ?? entry.summary ?? entry.id, "item")}`;
                      })
                      .join("\n")}`
                  : "Triage inbox is empty.",
            };
          }),
          Effect.mapError((cause) => new ServerPrepareTriageError({ cause })),
        ),

    // ---- Storage Cleanup ----
    [WS_METHODS.serverRunStorageCleanup]: () =>
      client.storageCleanupRun().pipe(
        Effect.map((raw) => {
          const report = mapStorageCleanupReport(raw, new Date(store.now()).toISOString());
          for (const emit of cleanupListeners) emit(report);
          return report;
        }),
        Effect.mapError(
          (cause) =>
            new ServerSettingsError({
              settingsPath: "/api/v1/storage/cleanup",
              operation: "write-file",
              cause,
            }),
        ),
      ),

    [WS_METHODS.serverGetStorageCleanupReport]: () =>
      Stream.unwrap(
        client.storageCleanupReport().pipe(
          Effect.map((raw) => {
            const initial =
              raw.report === null
                ? null
                : mapStorageCleanupReport(
                    raw.report && typeof raw.report === "object"
                      ? asRecord(raw.report)
                      : raw,
                    new Date(store.now()).toISOString(),
                  );
            return listening<StorageCleanupReport | null>((emit) => {
              emit(initial);
              cleanupListeners.add(emit);
              return () => void cleanupListeners.delete(emit);
            });
          }),
          Effect.orElseSucceed(() => Stream.succeed<StorageCleanupReport | null>(null)),
        ),
      ),

    // ---- Home Widgets ----
    [WS_METHODS.homeWidgetsSubscribe]: () =>
      Stream.unwrap(
        client.homeWidgetsList().pipe(
          Effect.map((raw) => {
            const nowIso = new Date(store.now()).toISOString();
            const initial: HomeWidgetListResult = {
              widgets: asArray(raw.widgets)
                .map((w) => mapHomeWidget(w, nowIso))
                .filter((w): w is HomeWidget => w !== null),
            };
            return listening<HomeWidgetListResult>((emit) => {
              emit(initial);
              widgetListeners.add(emit);
              return () => void widgetListeners.delete(emit);
            });
          }),
          Effect.mapError(
            (cause) =>
              new HomeWidgetError({
                message: cause.message || "Could not load home widgets.",
                cause,
              }),
          ),
        ),
      ),

    [WS_METHODS.homeWidgetsDelete]: Effect.fnUntraced(function* ({ id }) {
      yield* client.homeWidgetsDelete(id).pipe(
        Effect.mapError(
          (cause) =>
            new HomeWidgetError({
              message: cause.message || "Could not delete home widget.",
              widgetId: id,
              cause,
            }),
        ),
      );
      yield* broadcastWidgets();
      return { id };
    }),

    [WS_METHODS.homeWidgetsApplyEdits]: Effect.fnUntraced(function* (input) {
      const raw = yield* client
        .homeWidgetsApplyEdits({
          id: input.id,
          items: input.items,
          counters: input.counters,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new HomeWidgetError({
                message: cause.message || "Could not apply home widget edits.",
                widgetId: input.id,
                cause,
              }),
          ),
        );
      yield* broadcastWidgets();
      const updatedAt = asString(raw.updatedAt ?? raw.updated_at);
      return {
        applied: asNonNegInt(raw.applied, input.items.length + input.counters.length),
        ...(updatedAt ? { updatedAt } : {}),
      };
    }),

    // ---- Chat Attachments (POST /api/v1/blobs) ----
    [WS_METHODS.assetsPersistChatAttachments]: Effect.fnUntraced(function* (input) {
      const persisted: Array<ChatAttachment> = [];
      for (const attachment of input.attachments) {
        const parsed = parseDataUrl(attachment.dataUrl);
        const reply = yield* client
          .uploadBlobJson({
            mime_type: attachment.mimeType || parsed.mimeType,
            filename: attachment.name,
            base64_data: parsed.base64,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new PersistChatAttachmentsError({
                  message: cause.message || "Could not persist chat attachment.",
                  cause,
                }),
            ),
          );
        const meta = asRecord(reply.meta);
        const id = asString(meta.id ?? reply.id ?? attachment.id).trim();
        if (!id) {
          return yield* new PersistChatAttachmentsError({
            message: asString(reply.error, "Falq did not return a blob id for chat attachment."),
          });
        }
        persisted.push({
          type: "image",
          id,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: asNonNegInt(meta.size_bytes ?? reply.size_bytes, attachment.sizeBytes),
          ...(attachment.source !== undefined ? { source: attachment.source } : {}),
        });
      }
      return { attachments: persisted };
    }),

    // ---- MCP Apps (ui:// resources & tools) ----
    [WS_METHODS.mcpAppsReadResource]: Effect.fnUntraced(function* (input) {
      const listed = yield* client.mcpResources().pipe(Effect.orElseSucceed(() => ({ resources: [] })));
      const matched = asArray(listed.resources)
        .map(asRecord)
        .find((res) => asString(res.uri) === input.uri);
      const server = asString(matched?.server, "default").trim() || "default";
      const reply = yield* client.mcpReadResource({ server, uri: input.uri }).pipe(
        Effect.mapError(
          (cause) =>
            new McpAppRequestError({
              threadId: input.threadId,
              reason: "request-failed",
              cause,
            }),
        ),
      );
      if (reply.ok === false) {
        return yield* new McpAppRequestError({
          threadId: input.threadId,
          reason: "request-failed",
          cause: new Error(asString(reply.error, "MCP resource read failed.")),
        });
      }
      const contents = Array.isArray(reply.contents)
        ? reply.contents
        : [
            {
              uri: input.uri,
              mimeType: asString(matched?.mime_type ?? matched?.mimeType, "text/html"),
              text: asString(reply.content),
            },
          ];
      return { contents };
    }),

    [WS_METHODS.mcpAppsToolInfo]: (input) =>
      client.mcpTools.pipe(
        Effect.map((gateway) => {
          const tool = gateway.tools.find((t) => t.name === input.name);
          return {
            callable: tool !== undefined,
            readOnly: false,
            ...(tool ? { title: tool.name, tool } : {}),
          };
        }),
        Effect.mapError(
          (cause) =>
            new McpAppRequestError({
              threadId: input.threadId,
              reason: "request-failed",
              cause,
            }),
        ),
      ),

    [WS_METHODS.mcpAppsCallTool]: (input) =>
      client
        .mcpCallTool({ name: input.name, arguments: input.arguments })
        .pipe(
          Effect.map((reply) => ({
            content: Array.isArray(reply.content)
              ? reply.content
              : [{ type: "text", text: asString(reply.content ?? reply.output) }],
            ...(reply.structuredContent !== undefined
              ? { structuredContent: reply.structuredContent }
              : {}),
            ...(typeof reply.isError === "boolean" ? { isError: reply.isError } : {}),
          })),
          Effect.mapError(
            (cause) =>
              new McpAppRequestError({
                threadId: input.threadId,
                reason: "request-failed",
                cause,
              }),
          ),
        ),

    [WS_METHODS.mcpAppsUpdateModelContext]: (input) =>
      client
        .updateMcpAppContext(input.conversationThreadId ?? input.threadId, {
          server: input.itemId,
          context: {
            itemId: input.itemId,
            ...(input.content !== undefined ? { content: input.content } : {}),
            ...(input.structuredContent !== undefined
              ? { structuredContent: input.structuredContent }
              : {}),
          },
        })
        .pipe(
          Effect.asVoid,
          Effect.mapError(
            (cause) =>
              new McpAppRequestError({
                threadId: input.threadId,
                reason: "request-failed",
                cause,
              }),
          ),
        ),
  };
}
