/** Preview Browser Sessions and Device Controller (`device.*`) RPC handlers. */
import { ThreadId } from "@falq/contracts/baseSchemas";
import {
  type DeviceDetail,
  type DeviceHostStatus,
  type DeviceHostSummary,
  DeviceOperationError,
  type DevicePlatform,
  type DeviceServiceState,
  type DeviceSession,
  type DeviceSettings,
  type DeviceSummary,
  LOCAL_DEVICE_HOST_ID,
  LOCAL_DEVICE_HOST_LABEL,
} from "@falq/contracts/device";
import {
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  PREVIEW_VIEWPORT_MAX_DIMENSION,
  PREVIEW_VIEWPORT_MIN_DIMENSION,
  PREVIEW_ZOOM_LEVELS,
  PreviewClearProfileError,
  type PreviewEvent,
  PreviewSessionLookupError,
  type PreviewSessionSnapshot,
  type PreviewZoomFactor,
} from "@falq/contracts/preview";
import { WS_METHODS } from "@falq/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { FalqClient } from "./client.ts";
import { asArray, asBoolean, asNumber, asRecord, asString, cleanQuery } from "./coerce.ts";
import { type Handlers, listening, rereading } from "./rpc.ts";
import type { FalqStore } from "./store.ts";

const HOST_STATUSES = new Set(["disabled", "idle", "installing", "starting", "ready", "failed"]);
const normPlatform = (raw: unknown): DevicePlatform => (asString(raw).toLowerCase() === "ios" ? "ios" : "android");
const normHostStatus = (raw: unknown): DeviceHostStatus => {
  const s = asString(raw, "ready").toLowerCase();
  return HOST_STATUSES.has(s) ? (s as DeviceHostStatus) : "ready";
};

function nearestZoomFactor(raw: number): PreviewZoomFactor {
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_PREVIEW_ZOOM_FACTOR;
  let best: PreviewZoomFactor = DEFAULT_PREVIEW_ZOOM_FACTOR;
  let bestDiff = Math.abs(raw - best);
  for (const level of PREVIEW_ZOOM_LEVELS) {
    const diff = Math.abs(raw - level);
    if (diff < bestDiff) { best = level; bestDiff = diff; }
  }
  return best;
}

const clampViewport = (w: number, h: number) => ({
  width: Math.min(PREVIEW_VIEWPORT_MAX_DIMENSION, Math.max(PREVIEW_VIEWPORT_MIN_DIMENSION, Math.round(w || 1280))),
  height: Math.min(2160, Math.max(PREVIEW_VIEWPORT_MIN_DIMENSION, Math.round(h || 800))),
});

function toPreviewSnapshot(raw: unknown, fallbackThreadId: string, nowMs: number): PreviewSessionSnapshot {
  const r = asRecord(raw);
  const s = asRecord(r.session ?? r);
  const url = asString(s.url).trim();
  const title = asString(s.title).trim();
  const updatedMs = asNumber(s.updated_at_ms ?? s.created_at_ms, nowMs);
  return {
    threadId: asString(s.thread_id || s.threadId, fallbackThreadId).trim() || "global",
    tabId: asString(s.id || s.tabId || s.tab_id, `preview-${nowMs}`).trim() || `preview-${nowMs}`,
    navStatus: url ? { _tag: "Success", url, title: title || url } : { _tag: "Idle" },
    canGoBack: asBoolean(s.canGoBack),
    canGoForward: asBoolean(s.canGoForward),
    viewport: { _tag: "freeform", ...clampViewport(asNumber(s.width, 1280), asNumber(s.height, 800)) },
    zoomFactor: nearestZoomFactor(asNumber(s.zoom ?? s.zoomFactor, 1.0)),
    runtime: "server",
    updatedAt: typeof s.updatedAt === "string" && s.updatedAt.trim() ? s.updatedAt : new Date(updatedMs > 0 ? updatedMs : nowMs).toISOString(),
  };
}

function toDeviceSummary(raw: unknown): DeviceSummary | null {
  const r = asRecord(raw);
  const id = asString(r.id || r.device_id || r.deviceId).trim();
  if (!id) return null;
  return {
    hostId: asString(r.host_id || r.hostId, LOCAL_DEVICE_HOST_ID).trim() || LOCAL_DEVICE_HOST_ID,
    id, platform: normPlatform(r.platform), name: asString(r.name, id).trim() || id,
    version: asString(r.version || r.os_version),
    booted: asBoolean(r.booted, asString(r.state).toLowerCase() === "booted"),
    physical: asBoolean(r.physical),
  };
}

function toDeviceSession(raw: unknown, nowMs: number): DeviceSession | null {
  const r = asRecord(raw);
  const s = asRecord(r.session ?? r);
  const deviceId = asString(s.device_id || s.deviceId || s.id).trim();
  if (!deviceId) return null;
  return {
    threadId: ThreadId.make(asString(s.thread_id || s.threadId, "global").trim() || "global"),
    hostId: asString(s.host_id || s.hostId, LOCAL_DEVICE_HOST_ID).trim() || LOCAL_DEVICE_HOST_ID,
    deviceId, platform: normPlatform(s.platform),
    openedAt: asString(s.opened_at || s.openedAt).trim() || new Date(nowMs).toISOString(),
  };
}

function toDeviceHostSummary(raw: unknown, fbId = LOCAL_DEVICE_HOST_ID, fbLabel = LOCAL_DEVICE_HOST_LABEL): DeviceHostSummary {
  const r = asRecord(raw);
  const h = asRecord(r.host ?? r);
  const id = asString(h.id || h.host_id, fbId).trim() || fbId;
  const rawPlatforms = asArray(h.platforms);
  return {
    kind: asString(h.kind, id === LOCAL_DEVICE_HOST_ID ? "local" : "ssh") === "ssh" ? "ssh" : "local",
    id, label: asString(h.label || h.name, fbLabel).trim() || fbLabel,
    platforms: rawPlatforms.length > 0
      ? rawPlatforms.map((p) => { const pr = asRecord(p); return { platform: normPlatform(pr.platform), available: asBoolean(pr.available, true), ...(typeof pr.reason === "string" ? { reason: pr.reason } : {}) }; })
      : [{ platform: "android" as const, available: true }, { platform: "ios" as const, available: false }],
    hubInstalled: asBoolean(h.hub_installed ?? h.hubInstalled, true),
    agentDeviceInstalled: asBoolean(h.agent_device_installed ?? h.agentDeviceInstalled, true),
  };
}

function toDeviceServiceState(raw: Record<string, unknown>, nowMs: number, fallbackRev: number): DeviceServiceState {
  const st = asRecord(raw.state ?? raw);
  const rawHosts = asArray(st.hosts);
  const hosts = rawHosts.length > 0 ? rawHosts.map((h) => toDeviceHostSummary(h)) : [toDeviceHostSummary({}, LOCAL_DEVICE_HOST_ID, LOCAL_DEVICE_HOST_LABEL)];
  const hostStatus = normHostStatus(st.host_status ?? st.hostStatus ?? "ready");
  const hostStatuses: Record<string, { readonly status: DeviceHostStatus; readonly detail?: string }> = {};
  for (const h of hosts) hostStatuses[h.id] = { status: hostStatus };
  return {
    hostStatus,
    ...(typeof st.host_status_detail === "string" ? { hostStatusDetail: st.host_status_detail } : {}),
    hostStatuses, hosts,
    devices: asArray(st.devices).map(toDeviceSummary).filter((d): d is DeviceSummary => d !== null),
    sessions: asArray(st.sessions).map((s) => toDeviceSession(s, nowMs)).filter((s): s is DeviceSession => s !== null),
    onboardingCompleted: asBoolean(st.onboarding_completed ?? st.onboardingCompleted, true),
    agentAccessEnabled: asBoolean(st.agent_access_enabled ?? st.agentAccessEnabled, true),
    hubBasePath: asString(st.hub_base_path ?? st.hubBasePath, "/api/v1/devices"),
    revision: Math.max(fallbackRev, Math.floor(asNumber(st.revision, fallbackRev))),
  };
}

function toDeviceDetail(raw: Record<string, unknown>, deviceId: string, hostId: string, nowMs: number): DeviceDetail {
  const d = asRecord(raw.detail ?? raw);
  const rs = asRecord(d.settings);
  const app = asString(rs.appearance);
  const settings: DeviceSettings = {
    ...(app === "light" || app === "dark" ? { appearance: app } : {}),
    ...(typeof rs.reduceMotion === "boolean" ? { reduceMotion: rs.reduceMotion } : {}),
    ...(typeof rs.networkEnabled === "boolean" ? { networkEnabled: rs.networkEnabled } : {}),
  };
  const fg = asRecord(d.foreground_app ?? d.foregroundApp);
  const fgId = asString(fg.id).trim();
  return {
    hostId: asString(d.host_id || d.hostId, hostId).trim() || hostId,
    deviceId: asString(d.device_id || d.deviceId, deviceId).trim() || deviceId,
    settings,
    foregroundApp: fgId ? { id: fgId, ...(typeof fg.name === "string" ? { name: fg.name } : {}), ...(typeof fg.version === "string" ? { version: fg.version } : {}) } : null,
    readAt: asString(d.read_at || d.readAt).trim() || new Date(nowMs).toISOString(),
  };
}

const deviceOpError = (operation: string) => (cause: unknown) =>
  new DeviceOperationError({ operation, reason: "request_failed", cause });

export function previewAndDeviceHandlers({ client, store }: { readonly client: FalqClient; readonly store: FalqStore }): Handlers {
  let previewRev = 0;
  let deviceRev = 0;
  const nextPreviewRev = () => (previewRev += 1);
  const nextDeviceRev = () => (deviceRev += 1);
  const epoch = () => store.epoch || "falq";
  const lookupErr = (threadId: string, tabId: string) => () => new PreviewSessionLookupError({ threadId, tabId });

  return {
    [WS_METHODS.previewOpen]: (i) => {
      const vp = i.viewport !== undefined && i.viewport._tag !== "fill" ? { width: i.viewport.width, height: i.viewport.height } : { width: 1280, height: 800 };
      return client.previewSessionCreate({ url: i.url?.trim() || "http://localhost:3000", thread_id: i.threadId, ...vp, ...(i.profileId !== undefined ? { profile: i.profileId } : {}) }).pipe(
        Effect.map((raw) => { nextPreviewRev(); return toPreviewSnapshot(raw, i.threadId, store.now()); }),
        Effect.mapError(lookupErr(i.threadId, "new")),
      );
    },
    [WS_METHODS.previewList]: ({ threadId }) =>
      client.previewSessionsList().pipe(
        Effect.map((raw) => ({
          sessions: asArray(raw.sessions).map((e) => toPreviewSnapshot(e, threadId, store.now())).filter((s) => s.threadId === threadId || s.threadId === "global" || s.threadId === ""),
          serverEpoch: epoch(), revision: previewRev,
        })),
      ),
    [WS_METHODS.previewResize]: (i) => {
      const dims = i.viewport._tag === "fill" ? { width: 1280, height: 800 } : { width: i.viewport.width, height: i.viewport.height };
      return client.previewSessionPatch(i.tabId, dims).pipe(
        Effect.map((raw) => { nextPreviewRev(); return toPreviewSnapshot(raw, i.threadId, store.now()); }),
        Effect.mapError(lookupErr(i.threadId, i.tabId)),
      );
    },
    [WS_METHODS.previewAdjust]: (i) =>
      client.previewSessionPatch(i.tabId, {
        ...(i.zoomFactor !== undefined ? { zoom: i.zoomFactor } : {}),
        ...(i.colorScheme !== undefined ? { color_scheme: i.colorScheme } : {}),
        ...(i.hardReload !== undefined ? { hard_reload: i.hardReload } : {}),
        ...(i.clear !== undefined ? { clear: i.clear } : {}),
      }).pipe(
        Effect.map((raw) => { nextPreviewRev(); return toPreviewSnapshot(raw, i.threadId, store.now()); }),
        Effect.mapError(lookupErr(i.threadId, i.tabId)),
      ),
    [WS_METHODS.previewClose]: (i) =>
      Effect.gen(function* () {
        if (i.tabId !== undefined) {
          yield* client.previewSessionDelete(i.tabId).pipe(Effect.asVoid, Effect.mapError(lookupErr(i.threadId, i.tabId)));
          nextPreviewRev();
          return;
        }
        const listed = yield* client.previewSessionsList().pipe(Effect.catch(() => Effect.succeed({ sessions: [] } as Record<string, unknown>)));
        for (const entry of asArray(listed.sessions)) {
          const r = asRecord(entry);
          const id = asString(r.id).trim();
          const tid = asString(r.thread_id).trim();
          if (id && (tid === i.threadId || tid === "")) yield* client.previewSessionDelete(id).pipe(Effect.catch(() => Effect.void));
        }
        nextPreviewRev();
      }),
    [WS_METHODS.previewClearProfile]: ({ profileId }) =>
      client.previewProfilesClear({ profile_id: profileId }).pipe(Effect.asVoid, Effect.mapError((cause) => new PreviewClearProfileError({ profileId, cause }))),
    [WS_METHODS.previewReportProfiles]: (i) =>
      client.previewStatusReport({ profiles: i.profiles, default_profile_id: i.defaultProfileId, ...(i.recordingFrameRate !== undefined ? { recording_frame_rate: i.recordingFrameRate } : {}) }).pipe(Effect.asVoid),
    [WS_METHODS.previewReportStatus]: (i) =>
      client.previewStatusReport({ thread_id: i.threadId, tab_id: i.tabId, nav_status: i.navStatus, can_go_back: i.canGoBack, can_go_forward: i.canGoForward }).pipe(
        Effect.asVoid, Effect.mapError(lookupErr(i.threadId, i.tabId)),
      ),
    [WS_METHODS.subscribePreviewEvents]: () =>
      listening<PreviewEvent>((emit) =>
        store.listenEvents((ev) => {
          if (ev.event !== "preview_event") return;
          const nowMs = store.now();
          const createdAt = new Date(nowMs).toISOString();
          const { action, session, session_id } = ev.data;
          const tabId = session_id || (session ? asString(session.id).trim() : "") || `preview-${nowMs}`;
          const threadId = (session ? asString(session.thread_id || session.threadId).trim() : "") || "global";
          if (action === "closed") {
            emit({ type: "closed", threadId, tabId, createdAt, serverEpoch: epoch(), revision: nextPreviewRev() });
          } else if ((action === "opened" || action === "updated") && session !== null) {
            const snapshot = toPreviewSnapshot(session, threadId, nowMs);
            emit({ type: action === "opened" ? "opened" : "navigated", threadId: snapshot.threadId, tabId: snapshot.tabId, createdAt, serverEpoch: epoch(), revision: nextPreviewRev(), snapshot });
          }
        }),
      ),
    [WS_METHODS.subscribeHtmlPreviewTheme]: (i) =>
      Stream.concat(
        Stream.fromEffect(client.previewStatusReport({ thread_id: i.threadId, html_preview_theme: i.theme }).pipe(Effect.as(true as const), Effect.catch(() => Effect.succeed(true as const)))),
        Stream.never,
      ),

    [WS_METHODS.deviceList]: (i) =>
      client.devicesList(cleanQuery({ update_tool: i.updateTool, inspect_only: i.inspectOnly, retry_host_id: i.retryHostId })).pipe(
        Effect.map((raw) => toDeviceServiceState(raw, store.now(), nextDeviceRev())),
        Effect.mapError(deviceOpError("list")),
      ),
    [WS_METHODS.deviceConfigure]: (i) =>
      client.devicesConfigure({
        ...(i.enabled !== undefined ? { enabled: i.enabled } : {}),
        ...(i.agentAccessEnabled !== undefined ? { agent_access_enabled: i.agentAccessEnabled } : {}),
        ...(i.onboardingCompleted !== undefined ? { onboarding_completed: i.onboardingCompleted } : {}),
      }).pipe(Effect.map((raw) => toDeviceServiceState(raw, store.now(), nextDeviceRev())), Effect.mapError(deviceOpError("configure"))),
    [WS_METHODS.deviceTestHost]: (i) =>
      client.devicesTestHost({ id: i.id, label: i.label, target: i.target, ...(i.identityFile !== undefined ? { identity_file: i.identityFile } : {}), ...(i.port !== undefined ? { port: i.port } : {}) }).pipe(
        Effect.map((raw) => toDeviceHostSummary(raw, i.id, i.label)), Effect.mapError(deviceOpError("testHost")),
      ),
    [WS_METHODS.deviceOpen]: (i) =>
      client.deviceOpen(i.deviceId, { thread_id: i.threadId, host_id: i.hostId ?? LOCAL_DEVICE_HOST_ID, platform: i.platform, boot: i.boot ?? true }).pipe(
        Effect.map((raw) => toDeviceSession(raw, store.now()) ?? { threadId: i.threadId, hostId: i.hostId ?? LOCAL_DEVICE_HOST_ID, deviceId: i.deviceId, platform: i.platform, openedAt: new Date(store.now()).toISOString() }),
        Effect.mapError(deviceOpError("open")),
      ),
    [WS_METHODS.deviceClose]: (i) =>
      client.deviceClose(i.deviceId ?? "all", { thread_id: i.threadId, host_id: i.hostId ?? LOCAL_DEVICE_HOST_ID, shutdown: i.shutdown ?? false }).pipe(Effect.asVoid, Effect.mapError(deviceOpError("close"))),
    [WS_METHODS.deviceShutdown]: (i) =>
      client.deviceShutdown(i.deviceId, { host_id: i.hostId ?? LOCAL_DEVICE_HOST_ID, platform: i.platform }).pipe(Effect.asVoid, Effect.mapError(deviceOpError("shutdown"))),
    [WS_METHODS.deviceDetail]: (i) => {
      const hostId = i.hostId ?? LOCAL_DEVICE_HOST_ID;
      return client.deviceDetail(i.deviceId, { host_id: hostId }).pipe(Effect.map((raw) => toDeviceDetail(raw, i.deviceId, hostId, store.now())), Effect.mapError(deviceOpError("detail")));
    },
    [WS_METHODS.deviceAction]: (i) => {
      const hostId = i.hostId ?? LOCAL_DEVICE_HOST_ID;
      return client.deviceAction(i.deviceId, { ...i, host_id: hostId }).pipe(Effect.map((raw) => toDeviceDetail(raw, i.deviceId, hostId, store.now())), Effect.mapError(deviceOpError("action")));
    },
    [WS_METHODS.subscribeDeviceState]: () =>
      rereading(
        client.devicesList().pipe(
          Effect.map((raw) => toDeviceServiceState(raw, store.now(), nextDeviceRev())),
          Effect.catch(() => Effect.succeed(toDeviceServiceState({}, store.now(), nextDeviceRev()))),
        ),
        (notify) => store.listenEvents((ev) => { if (ev.event === "device_state_updated") notify(); }),
      ),
  };
}
