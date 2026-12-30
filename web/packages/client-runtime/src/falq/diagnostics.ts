/** Diagnostics, Usage, Resource Telemetry, Secrets Check, Keybindings, Triage, Storage Cleanup, Home Widgets, Chat Attachments, and MCP Apps RPC handlers. */
import { HomeWidgetId, ThreadId } from "@falq/contracts/baseSchemas";
import { type ChatAttachment, PersistChatAttachmentsError } from "@falq/contracts/chatAttachment";
import { type HomeWidget, HomeWidgetError, type HomeWidgetListResult } from "@falq/contracts/homeWidget";
import { type KeybindingShortcut, KeybindingsConfigError, type ResolvedKeybindingRule } from "@falq/contracts/keybindings";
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
import { ServerSettingsError, type StorageCleanupReport, type StorageCleanupReportEntry } from "@falq/contracts/settings";
import type { SecretSourceCheckResult } from "@falq/contracts/settingsSecretValue";
import { USAGE_CONTRACT_VERSION, type UsageBucket, UsageDay, type UsagePricing, type UsageProviderKind, UsageReadError, type UsageSummary } from "@falq/contracts/usage";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@falq/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import type { FalqClient } from "./client.ts";
import { asArray, asNonNegInt, asNumber, asRecord, asString, toUtc } from "./coerce.ts";
import { type Handlers, listening } from "./rpc.ts";
import type { FalqStore } from "./store.ts";

const USAGE_PROVIDERS = new Set(["claude", "codex", "grok", "cursor", "opencode", "antigravity", "pi", "muse", "githubCopilot"]);
const normUsageProvider = (raw: unknown): UsageProviderKind => {
  const s = asString(raw, "claude").trim();
  return USAGE_PROVIDERS.has(s) ? (s as UsageProviderKind) : "claude";
};

function parseShortcutString(raw: string): KeybindingShortcut {
  const parts = raw.split("+").map((p) => p.trim()).filter(Boolean);
  let metaKey = false, ctrlKey = false, shiftKey = false, altKey = false, modKey = false;
  let key = raw.trim() || " ";
  for (let i = 0; i < parts.length; i += 1) {
    const lower = parts[i]!.toLowerCase();
    if (i < parts.length - 1) {
      if (lower === "mod" || lower === "cmdorctrl") modKey = true;
      else if (lower === "meta" || lower === "cmd" || lower === "super") metaKey = true;
      else if (lower === "ctrl" || lower === "control") ctrlKey = true;
      else if (lower === "shift") shiftKey = true;
      else if (lower === "alt" || lower === "option") altKey = true;
    } else key = lower === "space" ? " " : parts[i]!;
  }
  return { key, metaKey, ctrlKey, shiftKey, altKey, modKey };
}

function parseDataUrl(dataUrl: string) {
  const m = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(dataUrl);
  return m ? { mimeType: m[1]?.trim() || "application/octet-stream", base64: m[2] ?? "" } : { mimeType: "application/octet-stream", base64: dataUrl };
}

const EMPTY_AGG: ResourceTelemetryAggregate = {
  processCount: 0, currentCpuPercent: 0, cpuTimeMs: 0, currentRssBytes: 0, peakRssBytes: 0,
  ioReadBytes: 0, ioWriteBytes: 0, ioReadBytesPerSecond: 0, ioWriteBytesPerSecond: 0, processStarts: 0, processExits: 0,
};

function mapPressureToTelemetry(raw: Record<string, unknown>, nowMs: number, sampleIntervalMs: number): ResourceTelemetrySnapshot {
  const readAt = toUtc(nowMs);
  const usedBytes = Math.max(0, (asNonNegInt(raw.mem_total_kib) - asNonNegInt(raw.mem_available_kib)) * 1024);
  const cpuPercent = asNumber(asRecord(raw.cpu).some_avg10, 0);
  const level = asString(raw.level, "ok");
  const backendAgg: ResourceTelemetryAggregate = { ...EMPTY_AGG, processCount: 1, currentCpuPercent: cpuPercent, currentRssBytes: usedBytes, peakRssBytes: usedBytes };
  const health: ResourceTelemetryHealth = {
    native: { status: raw.available === false ? "unavailable" : "healthy", lastSampleAt: Option.some(readAt), lastError: Option.none() },
    desktop: { status: "unavailable", lastSampleAt: Option.none(), lastError: Option.none() },
    sidecarVersion: Option.some("falq-blood"), sidecarPid: Option.none(),
    restartCount: 0, collectionDurationMicros: 0, scannedProcessCount: 1, retainedProcessCount: 1, inaccessibleProcessCount: 0,
  };
  return {
    readAt, sampleIntervalMs, processes: [],
    groups: { backend: backendAgg, electron: EMPTY_AGG, monitor: EMPTY_AGG, allT3: backendAgg },
    power: {
      source: "node-linux", idle: "false", idleSeconds: null, locked: "false", suspended: false,
      onBattery: "unknown", lowPowerMode: "unknown",
      thermalState: level === "critical" ? "critical" : level === "warn" ? "serious" : "nominal",
      stale: raw.available === false, updatedAt: readAt,
    },
    speedLimitPercent: Option.none(),
    attribution: { readAt, entries: [] },
    health,
  };
}

const mapPressureToHostResources = (raw: Record<string, unknown>, nowMs: number): HostResourcesSnapshot => ({
  sampledAt: Math.max(0, Math.floor(nowMs)),
  cpuUtilization: raw.available === false ? null : Math.max(0, Math.min(1, asNumber(asRecord(raw.cpu).some_avg10, 0) / 100)),
  cpuCount: Math.max(1, asNonNegInt(raw.cpu_count, 1)),
  availableMemoryBytes: asNonNegInt(raw.mem_available_kib) * 1024,
  totalMemoryBytes: asNonNegInt(raw.mem_total_kib) * 1024,
});

function mapStorageCleanupReport(raw: Record<string, unknown>, nowIso: string): StorageCleanupReport {
  const entries: StorageCleanupReportEntry[] = asArray(raw.entries).map((item) => {
    const r = asRecord(item);
    const kr = asString(r.kind, "worktree");
    const or = asString(r.outcome, "kept");
    const tid = asString(r.threadId ?? r.thread_id);
    const pp = r.projectPath ?? r.project_path;
    const tt = r.threadTitle ?? r.thread_title;
    const bf = r.bytesFreed ?? r.bytes_freed;
    return {
      kind: kr === "browser-artifacts" || kr === "logs" ? kr : "worktree",
      outcome: or === "removed" || or === "failed" ? or : "kept",
      reason: asString(r.reason),
      path: typeof r.path === "string" ? r.path : null,
      projectPath: typeof pp === "string" ? pp : null,
      threadId: tid ? ThreadId.make(tid) : null,
      threadTitle: typeof tt === "string" ? tt : null,
      bytes: typeof r.bytes === "number" ? r.bytes : null,
      files: typeof r.files === "number" ? r.files : null,
      ...(typeof bf === "number" ? { bytesFreed: bf } : {}),
    };
  });
  const c = asRecord(raw.counts);
  return {
    trigger: raw.trigger === "automatic" ? "automatic" : "manual",
    startedAt: asString(raw.startedAt ?? raw.started_at, nowIso),
    finishedAt: asString(raw.finishedAt ?? raw.finished_at, nowIso),
    entries,
    counts: {
      removed: asNonNegInt(c.removed ?? raw.pruned_items ?? entries.filter((e) => e.outcome === "removed").length),
      kept: asNonNegInt(c.kept ?? raw.stale_items ?? entries.filter((e) => e.outcome === "kept").length),
      failed: asNonNegInt(c.failed ?? entries.filter((e) => e.outcome === "failed").length),
    },
    omittedCount: asNonNegInt(raw.omittedCount ?? raw.omitted_count, 0),
    bytesFreed: asNumber(raw.bytesFreed ?? raw.bytes_freed ?? raw.reclaimed_bytes ?? raw.wal_reclaimed_bytes, 0),
  };
}

function mapHomeWidget(raw: unknown, nowIso: string): HomeWidget | null {
  const r = asRecord(raw);
  const id = asString(r.id).trim(), title = asString(r.title).trim();
  if (!id || !title) return null;
  const tid = asString(r.threadId ?? r.thread_id).trim();
  return {
    id: HomeWidgetId.make(id), title, elements: asArray(r.elements) as HomeWidget["elements"],
    ...(tid ? { threadId: ThreadId.make(tid) } : {}),
    createdAt: asString(r.createdAt ?? r.created_at, nowIso),
    updatedAt: asString(r.updatedAt ?? r.updated_at, nowIso),
  };
}

function parsePrometheusMetrics(text: string): ReadonlyMap<string, number> {
  const map = new Map<string, number>();
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.lastIndexOf(" ");
    if (i <= 0) continue;
    const val = Number(t.slice(i + 1).trim());
    if (Number.isFinite(val)) map.set(t.slice(0, i).trim(), val);
  }
  return map;
}

export function diagnosticsHandlers(context: {
  readonly client: FalqClient;
  readonly store: FalqStore;
  readonly resourcePollIntervalMs?: number;
}): Handlers {
  const { client, store } = context;
  const pollMs = context.resourcePollIntervalMs ?? 5_000;
  let keybindings: Array<ResolvedKeybindingRule> = [...DEFAULT_RESOLVED_KEYBINDINGS];
  const widgetListeners = new Set<(result: HomeWidgetListResult) => void>();
  const cleanupListeners = new Set<(report: StorageCleanupReport | null) => void>();
  const nowIso = () => new Date(store.now()).toISOString();
  const mcpErr = (threadId: ThreadId) => (cause: unknown) =>
    new McpAppRequestError({ threadId, reason: "request-failed", cause });

  const broadcastWidgets = Effect.fnUntraced(function* () {
    const raw = yield* client.homeWidgetsList().pipe(Effect.orElseSucceed(() => ({ widgets: [] })));
    const iso = nowIso();
    const result: HomeWidgetListResult = { widgets: asArray(raw.widgets).map((w) => mapHomeWidget(w, iso)).filter((w): w is HomeWidget => w !== null) };
    for (const emit of widgetListeners) emit(result);
    return result;
  });

  const saveKeybindings = (next: Array<ResolvedKeybindingRule>, fallbackMsg: string) =>
    client.patchSettings({ keybindings: next }).pipe(
      Effect.mapError((cause) => new KeybindingsConfigError({ configPath: "keybindings.json", detail: cause.message || fallbackMsg, cause })),
      Effect.map(() => { keybindings = next; return { keybindings: [...keybindings], issues: [] }; }),
    );

  return {
    [WS_METHODS.serverGetUsageSummary]: (input) =>
      client.usage().pipe(
        Effect.map((raw): UsageSummary => {
          const readAt = nowIso();
          const rawBuckets = asArray(raw.buckets);
          const buckets: Array<UsageBucket> = rawBuckets.length > 0
            ? rawBuckets.map((entry) => {
                const b = asRecord(entry), t = asRecord(b.totals);
                const dayStr = asString(b.day, input.untilDay);
                return {
                  day: UsageDay.make(/^\d{4}-\d{2}-\d{2}$/.test(dayStr) ? dayStr : input.untilDay),
                  provider: normUsageProvider(b.provider),
                  model: asString(b.model, "default").trim() || "default",
                  totals: {
                    uncachedInputTokens: asNonNegInt(t.uncachedInputTokens ?? b.input_tokens),
                    cachedInputTokens: asNonNegInt(t.cachedInputTokens ?? b.cache_read_tokens),
                    cacheCreationTokens: asNonNegInt(t.cacheCreationTokens ?? b.cache_creation_tokens),
                    outputTokens: asNonNegInt(t.outputTokens ?? b.output_tokens),
                    reasoningTokens: asNonNegInt(t.reasoningTokens ?? b.reasoning_tokens),
                  },
                  costUsd: asNumber(b.costUsd ?? b.cost_usd, 0),
                  cacheSavingsUsd: asNumber(b.cacheSavingsUsd ?? b.cache_savings_usd, 0),
                  costSource: b.costSource === "providerReported" || b.costSource === "unpriced" ? b.costSource : "modelPriced",
                  records: asNonNegInt(b.records, 1), unpricedRecords: asNonNegInt(b.unpricedRecords, 0), sessions: asNonNegInt(b.sessions, 1),
                };
              })
            : (() => {
                const inTok = asNonNegInt(raw.input_tokens), outTok = asNonNegInt(raw.output_tokens), cacheTok = asNonNegInt(raw.cache_read_tokens), costUsd = asNumber(raw.cost_usd, 0);
                return inTok > 0 || outTok > 0 || cacheTok > 0 || costUsd > 0
                  ? [{
                      day: input.untilDay, provider: "claude", model: asString(raw.model, "falq-aggregate").trim() || "falq-aggregate",
                      totals: { uncachedInputTokens: inTok, cachedInputTokens: cacheTok, cacheCreationTokens: 0, outputTokens: outTok, reasoningTokens: 0 },
                      costUsd, cacheSavingsUsd: 0, costSource: costUsd > 0 ? "providerReported" : "unpriced",
                      records: 1, unpricedRecords: costUsd > 0 ? 0 : 1, sessions: 1,
                    }]
                  : [];
              })();
          return {
            contractVersion: USAGE_CONTRACT_VERSION, readAt, timeZone: input.timeZone, sinceDay: input.sinceDay, untilDay: input.untilDay, buckets,
            sources: [{
              fingerprint: { hostId: store.config().environment.environmentId, provider: "claude", resolvedHomePath: "/api/v1/usage", volumeId: "falq-store" },
              status: "ok", scannedFiles: buckets.length, skippedFiles: 0, malformedRecords: 0,
              distinctSessions: buckets.reduce((s, b) => s + b.sessions, 0), message: null,
            }],
            pricing: { status: "fresh", source: "falq-blood", fetchedAt: readAt, knownModels: Math.max(1, buckets.length) },
            scanDurationMs: 0,
          };
        }),
        Effect.mapError((cause) => new UsageReadError({ reason: "scanFailed", detail: cause.message || "Could not read Falq usage summary.", cause })),
      ),

    [WS_METHODS.serverRefreshUsageRates]: () =>
      client.usage().pipe(
        Effect.map((raw): UsagePricing => ({ status: "fresh", source: asString(raw.pricing_source, "falq-blood").trim() || "falq-blood", fetchedAt: nowIso(), knownModels: asNonNegInt(raw.known_models, 1) })),
        Effect.orElseSucceed((): UsagePricing => ({ status: "unavailable", source: "falq-blood", fetchedAt: null, knownModels: 0 })),
      ),

    [WS_METHODS.subscribeResourceTelemetry]: () => {
      const fetchAndCache = client.systemPressure().pipe(
        Effect.tap((raw) => Effect.sync(() => store.setSystemPressure(raw))),
        Effect.map((raw) => mapPressureToTelemetry(raw, store.now(), pollMs)),
      );
      const livePushes = listening<ResourceTelemetrySnapshot>((emit) =>
        store.listenSystemPressure((raw) => emit(mapPressureToTelemetry(raw, store.now(), pollMs))),
      );
      const fallbackPoll = Stream.fromSchedule(Schedule.spaced(`${pollMs} millis`)).pipe(
        Stream.filter(() => !store.isSocketConnected), Stream.mapEffect(() => fetchAndCache),
      );
      const initial = Stream.fromEffect(Effect.suspend(() => {
        const cached = store.systemPressure();
        return cached !== null ? Effect.succeed(mapPressureToTelemetry(cached, store.now(), pollMs)) : fetchAndCache;
      }));
      return Stream.concat(initial, Stream.merge(livePushes, fallbackPoll));
    },

    [WS_METHODS.serverGetHostResources]: () =>
      Effect.suspend(() => {
        const cached = store.systemPressure();
        if (cached !== null && store.isSocketConnected) return Effect.succeed(mapPressureToHostResources(cached, store.now()));
        return client.systemPressure().pipe(Effect.tap((r) => Effect.sync(() => store.setSystemPressure(r))), Effect.map((r) => mapPressureToHostResources(r, store.now())));
      }),

    [WS_METHODS.serverGetResourceTelemetryHistory]: ({ windowMs, bucketMs }) =>
      client.systemPressure().pipe(
        Effect.map((raw): ResourceTelemetryHistory => {
          const nowMs = store.now(), snap = mapPressureToTelemetry(raw, nowMs, pollMs);
          const { currentCpuPercent: cpuPct, currentRssBytes: rssBytes } = snap.groups.backend;
          return {
            readAt: snap.readAt, windowMs, bucketMs, sampleIntervalMs: pollMs, retainedSampleCount: 1,
            buckets: [{ startedAt: toUtc(Math.max(0, nowMs - bucketMs)), endedAt: snap.readAt, avgCpuPercent: cpuPct, maxCpuPercent: cpuPct, maxRssBytes: rssBytes, ioReadBytes: 0, ioWriteBytes: 0, maxProcessCount: 1 }],
            topProcesses: [], health: snap.health,
          };
        }),
      ),

    [WS_METHODS.serverRetryResourceTelemetry]: () =>
      client.systemPressure().pipe(Effect.map((raw): ResourceTelemetryRetryResult => ({ accepted: true, snapshot: mapPressureToTelemetry(raw, store.now(), pollMs) }))),

    [WS_METHODS.serverGetTraceDiagnostics]: () =>
      Effect.all({
        traces: client.traces().pipe(Effect.orElseSucceed(() => ({ spans: [] }))),
        logs: client.logs(100).pipe(Effect.orElseSucceed(() => ({ logs: [] }))),
        extErrors: client.extensionErrors({ limit: 50 }).pipe(Effect.orElseSucceed(() => ({ errors: [] }))),
      }).pipe(
        Effect.map(({ traces, logs, extErrors }): ServerTraceDiagnosticsResult => {
          const nowMs = store.now(), readAt = toUtc(nowMs);
          const spans = asArray(asRecord(traces).spans).map(asRecord);
          const logRows = asArray(asRecord(logs).logs).map(asRecord);
          const extErrRows = asArray(asRecord(extErrors).errors).map(asRecord);
          const byName = new Map<string, { count: number; failureCount: number; totalMs: number; maxMs: number }>();
          const slowest: Array<ServerTraceDiagnosticsSpanOccurrence> = [];
          let failureCount = 0, slowSpanCount = 0;
          for (const sp of spans) {
            const name = asString(sp.name, "span").trim() || "span";
            const durationMs = asNumber(sp.duration_ms ?? sp.durationMs, 0);
            const failed = sp.ok === false || asString(sp.status).toLowerCase() === "error" || asString(sp.error).trim() !== "";
            if (failed) failureCount += 1;
            if (durationMs >= 500) slowSpanCount += 1;
            const agg = byName.get(name) ?? { count: 0, failureCount: 0, totalMs: 0, maxMs: 0 };
            agg.count += 1;
            if (failed) agg.failureCount += 1;
            agg.totalMs += durationMs;
            if (durationMs > agg.maxMs) agg.maxMs = durationMs;
            byName.set(name, agg);
            slowest.push({
              name, durationMs, endedAt: toUtc(asNumber(sp.ended_at_ms ?? sp.timestamp_ms, nowMs)),
              traceId: asString(sp.trace_id ?? sp.traceId, "trace").trim() || "trace",
              spanId: asString(sp.span_id ?? sp.spanId, "span").trim() || "span",
            });
          }
          const topSpansByCount: Array<ServerTraceDiagnosticsSpanSummary> = [...byName.entries()]
            .map(([name, a]) => ({ name, count: a.count, failureCount: a.failureCount, totalDurationMs: a.totalMs, averageDurationMs: a.count > 0 ? a.totalMs / a.count : 0, maxDurationMs: a.maxMs }))
            .sort((a, b) => b.count - a.count).slice(0, 20);
          slowest.sort((a, b) => b.durationMs - a.durationMs);
          const logLevelCounts: Record<string, number> = {};
          const warnAndErrLogs: Array<ServerTraceDiagnosticsLogEvent> = [];
          for (const r of logRows) {
            const level = asString(r.level, "info").trim().toLowerCase() || "info";
            logLevelCounts[level] = (logLevelCounts[level] ?? 0) + 1;
            if (level === "warn" || level === "warning" || level === "error" || level === "fatal") {
              warnAndErrLogs.push({
                spanName: asString(r.target ?? r.span_name, "falq").trim() || "falq", level,
                message: asString(r.message ?? r.msg, "(empty)").trim() || "(empty)",
                seenAt: toUtc(asNumber(r.timestamp_ms ?? r.at_ms, nowMs)),
                traceId: asString(r.trace_id, "log").trim() || "log", spanId: asString(r.span_id, "log").trim() || "log",
              });
            }
          }
          for (const err of extErrRows) {
            logLevelCounts.error = (logLevelCounts.error ?? 0) + 1;
            failureCount += 1;
            warnAndErrLogs.push({
              spanName: `ext:${asString(err.ext_id ?? err.extension_id, "unknown").trim() || "unknown"}`, level: "error",
              message: asString(err.message ?? err.error, "Extension error").trim() || "Extension error",
              seenAt: toUtc(asNumber(err.timestamp_ms ?? err.at_ms, nowMs)), traceId: "extensions", spanId: "errors",
            });
          }
          return {
            traceFilePath: "/api/v1/traces", scannedFilePaths: ["/api/v1/traces", "/api/v1/logs", "/api/v1/extensions/errors"],
            readAt, recordCount: spans.length + logRows.length + extErrRows.length, parseErrorCount: 0,
            firstSpanAt: spans.length > 0 ? Option.some(readAt) : Option.none(),
            lastSpanAt: spans.length > 0 ? Option.some(readAt) : Option.none(),
            failureCount, interruptionCount: 0, slowSpanThresholdMs: 500, slowSpanCount, logLevelCounts,
            topSpansByCount, slowestSpans: slowest.slice(0, 20), commonFailures: [], latestFailures: [],
            latestWarningAndErrorLogs: warnAndErrLogs.slice(-50), partialFailure: Option.none(), error: Option.none(),
          };
        }),
      ),

    [WS_METHODS.serverGetProcessDiagnostics]: () =>
      Effect.all({
        metrics: client.metricsText().pipe(Effect.orElseSucceed(() => "")),
        pressure: client.systemPressure().pipe(Effect.orElseSucceed(() => ({}))),
      }).pipe(
        Effect.map(({ metrics, pressure }): ServerProcessDiagnosticsResult => {
          const parsed = parsePrometheusMetrics(metrics), p = asRecord(pressure);
          const rssBytes = asNonNegInt(parsed.get("process_resident_memory_bytes")) || Math.max(0, (asNonNegInt(p.mem_total_kib) - asNonNegInt(p.mem_available_kib)) * 1024);
          const cpuPct = asNumber(asRecord(p.cpu).some_avg10, 0);
          return {
            serverPid: 1, readAt: toUtc(store.now()), processCount: 1, totalRssBytes: rssBytes, totalCpuPercent: cpuPct,
            processes: [{ pid: 1, startTimeMs: 0, ppid: 0, pgid: Option.none(), status: "running", cpuPercent: cpuPct, rssBytes, elapsed: "0s", command: "falq", name: "falq", depth: 0, childPids: [] }],
            error: Option.none(),
          };
        }),
      ),

    [WS_METHODS.serverCheckSecretSource]: ({ source }) =>
      client.checkSecretSource({ provider: source.provider, reference: source.reference }).pipe(
        Effect.map((raw): SecretSourceCheckResult =>
          raw.ok === true || raw.resolved === true || raw._tag === "Resolved"
            ? { _tag: "Resolved" }
            : { _tag: "Failed", detail: asString(raw.detail ?? raw.error ?? raw.message).trim() || `Secret reference ${source.reference} could not be resolved.` },
        ),
        Effect.catch((e) => Effect.succeed<SecretSourceCheckResult>({ _tag: "Failed", detail: e.message || "Secret check failed." })),
      ),

    [WS_METHODS.serverUpsertKeybinding]: (input) =>
      saveKeybindings(
        [...keybindings.filter((e) => e.command !== input.command && (input.replace === undefined || e.command !== input.replace.command)), { command: input.command, shortcut: parseShortcutString(input.key) }],
        "Could not persist keybindings.",
      ),
    [WS_METHODS.serverRemoveKeybinding]: (input) =>
      saveKeybindings(keybindings.filter((e) => e.command !== input.command), "Could not remove keybinding."),

    [WS_METHODS.serverPrepareTriage]: (input) =>
      client.triage({ ...(input.client.label ? { client: input.client.label } : {}), ...(input.client.surface ? { surface: input.client.surface } : {}) }).pipe(
        Effect.map((raw) => {
          const r = asRecord(raw), prompt = asString(r.prompt);
          if (prompt) return { prompt };
          const items = asArray(r.items ?? r.entries);
          return { prompt: items.length > 0 ? `Triage inbox (${items.length} items):\n${items.map((i) => `- ${asString(asRecord(i).title ?? asRecord(i).summary ?? asRecord(i).id, "item")}`).join("\n")}` : "Triage inbox is empty." };
        }),
        Effect.mapError((cause) => new ServerPrepareTriageError({ cause })),
      ),

    [WS_METHODS.serverRunStorageCleanup]: () =>
      client.storageCleanupRun().pipe(
        Effect.map((raw) => {
          const report = mapStorageCleanupReport(raw, nowIso());
          for (const emit of cleanupListeners) emit(report);
          return report;
        }),
        Effect.mapError((cause) => new ServerSettingsError({ settingsPath: "/api/v1/storage/cleanup", operation: "write-file", cause })),
      ),

    [WS_METHODS.serverGetStorageCleanupReport]: () =>
      Stream.unwrap(
        client.storageCleanupReport().pipe(
          Effect.map((raw) => {
            const initial = raw.report === null ? null : mapStorageCleanupReport(raw.report && typeof raw.report === "object" ? asRecord(raw.report) : raw, nowIso());
            return listening<StorageCleanupReport | null>((emit) => {
              emit(initial);
              cleanupListeners.add(emit);
              return () => void cleanupListeners.delete(emit);
            });
          }),
          Effect.orElseSucceed(() => Stream.succeed<StorageCleanupReport | null>(null)),
        ),
      ),

    [WS_METHODS.homeWidgetsSubscribe]: () =>
      Stream.unwrap(
        client.homeWidgetsList().pipe(
          Effect.map((raw) => {
            const iso = nowIso();
            const initial: HomeWidgetListResult = { widgets: asArray(raw.widgets).map((w) => mapHomeWidget(w, iso)).filter((w): w is HomeWidget => w !== null) };
            return listening<HomeWidgetListResult>((emit) => {
              emit(initial);
              widgetListeners.add(emit);
              return () => void widgetListeners.delete(emit);
            });
          }),
          Effect.mapError((cause) => new HomeWidgetError({ message: cause.message || "Could not load home widgets.", cause })),
        ),
      ),

    [WS_METHODS.homeWidgetsDelete]: Effect.fnUntraced(function* ({ id }) {
      yield* client.homeWidgetsDelete(id).pipe(Effect.mapError((cause) => new HomeWidgetError({ message: cause.message || "Could not delete home widget.", widgetId: id, cause })));
      yield* broadcastWidgets();
      return { id };
    }),

    [WS_METHODS.homeWidgetsApplyEdits]: Effect.fnUntraced(function* (input) {
      const raw = yield* client.homeWidgetsApplyEdits({ id: input.id, items: input.items, counters: input.counters }).pipe(
        Effect.mapError((cause) => new HomeWidgetError({ message: cause.message || "Could not apply home widget edits.", widgetId: input.id, cause })),
      );
      yield* broadcastWidgets();
      const updatedAt = asString(raw.updatedAt ?? raw.updated_at);
      return { applied: asNonNegInt(raw.applied, input.items.length + input.counters.length), ...(updatedAt ? { updatedAt } : {}) };
    }),

    [WS_METHODS.assetsPersistChatAttachments]: Effect.fnUntraced(function* (input) {
      const persisted: Array<ChatAttachment> = [];
      for (const a of input.attachments) {
        const parsed = parseDataUrl(a.dataUrl);
        const reply = yield* client.uploadBlobJson({ mime_type: a.mimeType || parsed.mimeType, filename: a.name, base64_data: parsed.base64 }).pipe(
          Effect.mapError((cause) => new PersistChatAttachmentsError({ message: cause.message || "Could not persist chat attachment.", cause })),
        );
        const meta = asRecord(reply.meta);
        const id = asString(meta.id ?? reply.id ?? a.id).trim();
        if (!id) return yield* new PersistChatAttachmentsError({ message: asString(reply.error, "Falq did not return a blob id for chat attachment.") });
        persisted.push({ type: "image", id, name: a.name, mimeType: a.mimeType, sizeBytes: asNonNegInt(meta.size_bytes ?? reply.size_bytes, a.sizeBytes), ...(a.source !== undefined ? { source: a.source } : {}) });
      }
      return { attachments: persisted };
    }),

    [WS_METHODS.mcpAppsReadResource]: Effect.fnUntraced(function* (input) {
      const listed = yield* client.mcpResources().pipe(Effect.orElseSucceed(() => ({ resources: [] })));
      const matched = asArray(listed.resources).map(asRecord).find((res) => asString(res.uri) === input.uri);
      const reply = yield* client.mcpReadResource({ server: asString(matched?.server, "default").trim() || "default", uri: input.uri }).pipe(Effect.mapError(mcpErr(input.threadId)));
      if (reply.ok === false) return yield* mcpErr(input.threadId)(new Error(asString(reply.error, "MCP resource read failed.")));
      return {
        contents: Array.isArray(reply.contents)
          ? reply.contents
          : [{ uri: input.uri, mimeType: asString(matched?.mime_type ?? matched?.mimeType, "text/html"), text: asString(reply.content) }],
      };
    }),

    [WS_METHODS.mcpAppsToolInfo]: (input) =>
      client.mcpTools.pipe(
        Effect.map((gw) => {
          const tool = gw.tools.find((t) => t.name === input.name);
          return { callable: tool !== undefined, readOnly: false, ...(tool ? { title: tool.name, tool } : {}) };
        }),
        Effect.mapError(mcpErr(input.threadId)),
      ),

    [WS_METHODS.mcpAppsCallTool]: (input) =>
      client.mcpCallTool({ name: input.name, arguments: input.arguments }).pipe(
        Effect.map((reply) => ({
          content: Array.isArray(reply.content) ? reply.content : [{ type: "text", text: asString(reply.content ?? reply.output) }],
          ...(reply.structuredContent !== undefined ? { structuredContent: reply.structuredContent } : {}),
          ...(typeof reply.isError === "boolean" ? { isError: reply.isError } : {}),
        })),
        Effect.mapError(mcpErr(input.threadId)),
      ),

    [WS_METHODS.mcpAppsUpdateModelContext]: (input) =>
      client.updateMcpAppContext(input.conversationThreadId ?? input.threadId, {
        server: input.itemId,
        context: {
          itemId: input.itemId,
          ...(input.content !== undefined ? { content: input.content } : {}),
          ...(input.structuredContent !== undefined ? { structuredContent: input.structuredContent } : {}),
        },
      }).pipe(Effect.asVoid, Effect.mapError(mcpErr(input.threadId))),
  };
}
