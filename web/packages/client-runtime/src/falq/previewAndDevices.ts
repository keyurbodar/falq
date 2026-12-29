/**
 * Wave 3+4B: Preview Browser Sessions and Device Controller (`device.*`) RPC handlers.
 *
 * Covers:
 * - Preview Sessions: `preview.open`, `preview.close`, `preview.list`, `preview.adjust`,
 *   `preview.resize`, `preview.clearProfile`, `preview.reportProfiles`,
 *   `preview.reportStatus`, `subscribePreviewEvents`, `subscribeHtmlPreviewTheme`
 * - Device Controller: `device.list`, `device.open`, `device.close`, `device.detail`,
 *   `device.action`, `device.configure`, `device.shutdown`, `device.testHost`,
 *   `subscribeDeviceState`
 */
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
import { type Handlers, listening, messageOf, rereading } from "./rpc.ts";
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

const asBoolean = (value: unknown, fallback = false): boolean =>
  typeof value === "boolean" ? value : fallback;

function nearestZoomFactor(raw: number): PreviewZoomFactor {
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_PREVIEW_ZOOM_FACTOR;
  let best: PreviewZoomFactor = DEFAULT_PREVIEW_ZOOM_FACTOR;
  let bestDiff = Math.abs(raw - best);
  for (const level of PREVIEW_ZOOM_LEVELS) {
    const diff = Math.abs(raw - level);
    if (diff < bestDiff) {
      best = level;
      bestDiff = diff;
    }
  }
  return best;
}

function clampViewport(width: number, height: number): { readonly width: number; readonly height: number } {
  const clampedW = Math.min(
    PREVIEW_VIEWPORT_MAX_DIMENSION,
    Math.max(PREVIEW_VIEWPORT_MIN_DIMENSION, Math.round(width || 1280)),
  );
  const clampedH = Math.min(
    2160,
    Math.max(PREVIEW_VIEWPORT_MIN_DIMENSION, Math.round(height || 800)),
  );
  return { width: clampedW, height: clampedH };
}

function toPreviewSnapshot(
  raw: unknown,
  fallbackThreadId: string,
  nowMs: number,
): PreviewSessionSnapshot {
  const rec = asRecord(raw);
  const session = asRecord(rec.session ?? rec);
  const id = asString(session.id || session.tabId || session.tab_id, `preview-${nowMs}`).trim();
  const threadId = asString(session.thread_id || session.threadId, fallbackThreadId).trim() || "global";
  const url = asString(session.url).trim();
  const title = asString(session.title).trim();
  const width = asNumber(session.width, 1280);
  const height = asNumber(session.height, 800);
  const zoom = asNumber(session.zoom ?? session.zoomFactor, 1.0);
  const updatedMs = asNumber(session.updated_at_ms ?? session.created_at_ms, nowMs);
  const updatedAt =
    typeof session.updatedAt === "string" && session.updatedAt.trim() !== ""
      ? session.updatedAt
      : new Date(updatedMs > 0 ? updatedMs : nowMs).toISOString();

  return {
    threadId,
    tabId: id || `preview-${nowMs}`,
    navStatus:
      url !== ""
        ? {
            _tag: "Success",
            url,
            title: title || url,
          }
        : { _tag: "Idle" },
    canGoBack: asBoolean(session.canGoBack, false),
    canGoForward: asBoolean(session.canGoForward, false),
    viewport: {
      _tag: "freeform",
      ...clampViewport(width, height),
    },
    zoomFactor: nearestZoomFactor(zoom),
    runtime: "server",
    updatedAt,
  };
}

function normalizeDevicePlatform(raw: unknown): DevicePlatform {
  return asString(raw).toLowerCase() === "ios" ? "ios" : "android";
}

function normalizeHostStatus(raw: unknown): DeviceHostStatus {
  const s = asString(raw, "ready").toLowerCase();
  if (
    s === "disabled" ||
    s === "idle" ||
    s === "installing" ||
    s === "starting" ||
    s === "ready" ||
    s === "failed"
  ) {
    return s;
  }
  return "ready";
}

function toDeviceSummary(raw: unknown): DeviceSummary | null {
  const rec = asRecord(raw);
  const id = asString(rec.id || rec.device_id || rec.deviceId).trim();
  if (id === "") return null;
  const hostId = asString(rec.host_id || rec.hostId, LOCAL_DEVICE_HOST_ID).trim() || LOCAL_DEVICE_HOST_ID;
  const name = asString(rec.name, id).trim() || id;
  return {
    hostId,
    id,
    platform: normalizeDevicePlatform(rec.platform),
    name,
    version: asString(rec.version || rec.os_version),
    booted: asBoolean(rec.booted, asString(rec.state).toLowerCase() === "booted"),
    physical: asBoolean(rec.physical, false),
  };
}

function toDeviceSession(raw: unknown, nowMs: number): DeviceSession | null {
  const rec = asRecord(raw);
  const sess = asRecord(rec.session ?? rec);
  const deviceId = asString(sess.device_id || sess.deviceId || sess.id).trim();
  if (deviceId === "") return null;
  const threadId = asString(sess.thread_id || sess.threadId, "global").trim() || "global";
  const hostId = asString(sess.host_id || sess.hostId, LOCAL_DEVICE_HOST_ID).trim() || LOCAL_DEVICE_HOST_ID;
  const openedAt =
    asString(sess.opened_at || sess.openedAt).trim() || new Date(nowMs).toISOString();
  return {
    threadId: ThreadId.make(threadId),
    hostId,
    deviceId,
    platform: normalizeDevicePlatform(sess.platform),
    openedAt,
  };
}

function toDeviceHostSummary(raw: unknown, fallbackId = LOCAL_DEVICE_HOST_ID, fallbackLabel = LOCAL_DEVICE_HOST_LABEL): DeviceHostSummary {
  const rec = asRecord(raw);
  const host = asRecord(rec.host ?? rec);
  const id = asString(host.id || host.host_id, fallbackId).trim() || fallbackId;
  const label = asString(host.label || host.name, fallbackLabel).trim() || fallbackLabel;
  const rawKind = asString(host.kind, id === LOCAL_DEVICE_HOST_ID ? "local" : "ssh");
  const kind: "local" | "ssh" = rawKind === "ssh" ? "ssh" : "local";
  const rawPlatforms = asArray(host.platforms);
  const platforms =
    rawPlatforms.length > 0
      ? rawPlatforms.map((p) => {
          const pr = asRecord(p);
          return {
            platform: normalizeDevicePlatform(pr.platform),
            available: asBoolean(pr.available, true),
            ...(typeof pr.reason === "string" ? { reason: pr.reason } : {}),
          };
        })
      : [
          { platform: "android" as const, available: true },
          { platform: "ios" as const, available: false },
        ];
  return {
    kind,
    id,
    label,
    platforms,
    hubInstalled: asBoolean(host.hub_installed ?? host.hubInstalled, true),
    agentDeviceInstalled: asBoolean(host.agent_device_installed ?? host.agentDeviceInstalled, true),
  };
}

function toDeviceServiceState(
  raw: Record<string, unknown>,
  nowMs: number,
  fallbackRevision: number,
): DeviceServiceState {
  const state = asRecord(raw.state ?? raw);
  const devices = asArray(state.devices)
    .map(toDeviceSummary)
    .filter((d): d is DeviceSummary => d !== null);
  const sessions = asArray(state.sessions)
    .map((s) => toDeviceSession(s, nowMs))
    .filter((s): s is DeviceSession => s !== null);
  const rawHosts = asArray(state.hosts);
  const hosts: ReadonlyArray<DeviceHostSummary> =
    rawHosts.length > 0
      ? rawHosts.map((h) => toDeviceHostSummary(h))
      : [toDeviceHostSummary({}, LOCAL_DEVICE_HOST_ID, LOCAL_DEVICE_HOST_LABEL)];
  const hostStatus = normalizeHostStatus(state.host_status ?? state.hostStatus ?? "ready");
  const hostStatuses: Record<string, { readonly status: DeviceHostStatus; readonly detail?: string }> = {};
  for (const host of hosts) {
    hostStatuses[host.id] = { status: hostStatus };
  }
  const revision = Math.max(
    fallbackRevision,
    Math.floor(asNumber(state.revision, fallbackRevision)),
  );
  return {
    hostStatus,
    ...(typeof state.host_status_detail === "string"
      ? { hostStatusDetail: state.host_status_detail }
      : {}),
    hostStatuses,
    hosts,
    devices,
    sessions,
    onboardingCompleted: asBoolean(state.onboarding_completed ?? state.onboardingCompleted, true),
    agentAccessEnabled: asBoolean(state.agent_access_enabled ?? state.agentAccessEnabled, true),
    hubBasePath: asString(state.hub_base_path ?? state.hubBasePath, "/api/v1/devices"),
    revision,
  };
}

function toDeviceDetail(
  raw: Record<string, unknown>,
  deviceId: string,
  hostId: string,
  nowMs: number,
): DeviceDetail {
  const detail = asRecord(raw.detail ?? raw);
  const rawSettings = asRecord(detail.settings);
  const appearanceRaw = asString(rawSettings.appearance);
  const settings: DeviceSettings = {
    ...(appearanceRaw === "light" || appearanceRaw === "dark" ? { appearance: appearanceRaw } : {}),
    ...(typeof rawSettings.reduceMotion === "boolean" ? { reduceMotion: rawSettings.reduceMotion } : {}),
    ...(typeof rawSettings.networkEnabled === "boolean" ? { networkEnabled: rawSettings.networkEnabled } : {}),
  };
  const fgRaw = asRecord(detail.foreground_app ?? detail.foregroundApp);
  const fgId = asString(fgRaw.id).trim();
  return {
    hostId: asString(detail.host_id || detail.hostId, hostId).trim() || hostId,
    deviceId: asString(detail.device_id || detail.deviceId, deviceId).trim() || deviceId,
    settings,
    foregroundApp:
      fgId !== ""
        ? {
            id: fgId,
            ...(typeof fgRaw.name === "string" ? { name: fgRaw.name } : {}),
            ...(typeof fgRaw.version === "string" ? { version: fgRaw.version } : {}),
          }
        : null,
    readAt: asString(detail.read_at || detail.readAt).trim() || new Date(nowMs).toISOString(),
  };
}

const deviceOpError = (operation: string) => (cause: unknown) =>
  new DeviceOperationError({
    operation,
    reason: "request_failed",
    cause,
  });

export function previewAndDeviceHandlers(context: {
  readonly client: FalqClient;
  readonly store: FalqStore;
}): Handlers {
  const { client, store } = context;

  let previewRevision = 0;
  let deviceRevision = 0;

  const nextPreviewRev = () => {
    previewRevision += 1;
    return previewRevision;
  };

  const nextDeviceRev = () => {
    deviceRevision += 1;
    return deviceRevision;
  };

  const serverEpoch = () => store.epoch || "falq";

  return {
    // ---- Preview Browser Sessions ----
    [WS_METHODS.previewOpen]: (input) => {
      const url = input.url?.trim() || "http://localhost:3000";
      const viewport =
        input.viewport !== undefined && input.viewport._tag !== "fill"
          ? { width: input.viewport.width, height: input.viewport.height }
          : { width: 1280, height: 800 };
      return client
        .previewSessionCreate({
          url,
          thread_id: input.threadId,
          width: viewport.width,
          height: viewport.height,
          ...(input.profileId !== undefined ? { profile: input.profileId } : {}),
        })
        .pipe(
          Effect.map((raw) => {
            nextPreviewRev();
            return toPreviewSnapshot(raw, input.threadId, store.now());
          }),
          Effect.mapError(
            () =>
              new PreviewSessionLookupError({
                threadId: input.threadId,
                tabId: "new",
              }),
          ),
        );
    },

    [WS_METHODS.previewList]: (input) =>
      client.previewSessionsList().pipe(
        Effect.map((raw) => {
          const nowMs = store.now();
          const sessions = asArray(raw.sessions)
            .map((entry) => toPreviewSnapshot(entry, input.threadId, nowMs))
            .filter(
              (session) =>
                session.threadId === input.threadId ||
                session.threadId === "global" ||
                session.threadId === "",
            );
          return {
            sessions,
            serverEpoch: serverEpoch(),
            revision: previewRevision,
          };
        }),
      ),

    [WS_METHODS.previewResize]: (input) => {
      const dims =
        input.viewport._tag === "fill"
          ? { width: 1280, height: 800 }
          : { width: input.viewport.width, height: input.viewport.height };
      return client
        .previewSessionPatch(input.tabId, {
          width: dims.width,
          height: dims.height,
        })
        .pipe(
          Effect.map((raw) => {
            nextPreviewRev();
            return toPreviewSnapshot(raw, input.threadId, store.now());
          }),
          Effect.mapError(
            () =>
              new PreviewSessionLookupError({
                threadId: input.threadId,
                tabId: input.tabId,
              }),
          ),
        );
    },

    [WS_METHODS.previewAdjust]: (input) =>
      client
        .previewSessionPatch(input.tabId, {
          ...(input.zoomFactor !== undefined ? { zoom: input.zoomFactor } : {}),
          ...(input.colorScheme !== undefined ? { color_scheme: input.colorScheme } : {}),
          ...(input.hardReload !== undefined ? { hard_reload: input.hardReload } : {}),
          ...(input.clear !== undefined ? { clear: input.clear } : {}),
        })
        .pipe(
          Effect.map((raw) => {
            nextPreviewRev();
            return toPreviewSnapshot(raw, input.threadId, store.now());
          }),
          Effect.mapError(
            () =>
              new PreviewSessionLookupError({
                threadId: input.threadId,
                tabId: input.tabId,
              }),
          ),
        ),

    [WS_METHODS.previewClose]: (input) =>
      Effect.gen(function* () {
        if (input.tabId !== undefined) {
          yield* client.previewSessionDelete(input.tabId).pipe(
            Effect.asVoid,
            Effect.mapError(
              () =>
                new PreviewSessionLookupError({
                  threadId: input.threadId,
                  tabId: input.tabId!,
                }),
            ),
          );
          nextPreviewRev();
          return;
        }
        const listed = yield* client
          .previewSessionsList()
          .pipe(Effect.catch(() => Effect.succeed({ sessions: [] } as Record<string, unknown>)));
        for (const entry of asArray(listed.sessions)) {
          const rec = asRecord(entry);
          const id = asString(rec.id).trim();
          const threadId = asString(rec.thread_id).trim();
          if (id !== "" && (threadId === input.threadId || threadId === "")) {
            yield* client
              .previewSessionDelete(id)
              .pipe(Effect.catch(() => Effect.void));
          }
        }
        nextPreviewRev();
      }),

    [WS_METHODS.previewClearProfile]: (input) =>
      client.previewProfilesClear({ profile_id: input.profileId }).pipe(
        Effect.asVoid,
        Effect.mapError(
          (cause) =>
            new PreviewClearProfileError({
              profileId: input.profileId,
              cause,
            }),
        ),
      ),

    [WS_METHODS.previewReportProfiles]: (input) =>
      client
        .previewStatusReport({
          profiles: input.profiles,
          default_profile_id: input.defaultProfileId,
          ...(input.recordingFrameRate !== undefined
            ? { recording_frame_rate: input.recordingFrameRate }
            : {}),
        })
        .pipe(Effect.asVoid),

    [WS_METHODS.previewReportStatus]: (input) =>
      client
        .previewStatusReport({
          thread_id: input.threadId,
          tab_id: input.tabId,
          nav_status: input.navStatus,
          can_go_back: input.canGoBack,
          can_go_forward: input.canGoForward,
        })
        .pipe(
          Effect.asVoid,
          Effect.mapError(
            () =>
              new PreviewSessionLookupError({
                threadId: input.threadId,
                tabId: input.tabId,
              }),
          ),
        ),

    [WS_METHODS.subscribePreviewEvents]: () =>
      listening<PreviewEvent>((emit) =>
        store.listenEvents((event) => {
          if (event.event !== "preview_event") return;
          const nowMs = store.now();
          const createdAt = new Date(nowMs).toISOString();
          const action = event.data.action;
          const session = event.data.session;
          const tabId =
            event.data.session_id ||
            (session !== null ? asString(session.id).trim() : "") ||
            `preview-${nowMs}`;
          const threadId =
            (session !== null ? asString(session.thread_id || session.threadId).trim() : "") ||
            "global";

          if (action === "closed") {
            emit({
              type: "closed",
              threadId,
              tabId,
              createdAt,
              serverEpoch: serverEpoch(),
              revision: nextPreviewRev(),
            });
            return;
          }
          if (action === "opened" && session !== null) {
            const snapshot = toPreviewSnapshot(session, threadId, nowMs);
            emit({
              type: "opened",
              threadId: snapshot.threadId,
              tabId: snapshot.tabId,
              createdAt,
              serverEpoch: serverEpoch(),
              revision: nextPreviewRev(),
              snapshot,
            });
            return;
          }
          if (action === "updated" && session !== null) {
            const snapshot = toPreviewSnapshot(session, threadId, nowMs);
            emit({
              type: "navigated",
              threadId: snapshot.threadId,
              tabId: snapshot.tabId,
              createdAt,
              serverEpoch: serverEpoch(),
              revision: nextPreviewRev(),
              snapshot,
            });
          }
        }),
      ),

    [WS_METHODS.subscribeHtmlPreviewTheme]: (input) =>
      Stream.concat(
        Stream.fromEffect(
          client
            .previewStatusReport({
              thread_id: input.threadId,
              html_preview_theme: input.theme,
            })
            .pipe(
              Effect.as(true as const),
              Effect.catch(() => Effect.succeed(true as const)),
            ),
        ),
        Stream.never,
      ),

    // ---- Device Controller ----
    [WS_METHODS.deviceList]: (input) => {
      const query: Record<string, string | number | undefined> = {
        ...(input.updateTool !== undefined ? { update_tool: input.updateTool } : {}),
        ...(input.inspectOnly !== undefined ? { inspect_only: input.inspectOnly ? "1" : "0" } : {}),
        ...(input.retryHostId !== undefined ? { retry_host_id: input.retryHostId } : {}),
      };
      return client.devicesList(Object.keys(query).length > 0 ? query : undefined).pipe(
        Effect.map((raw) => toDeviceServiceState(raw, store.now(), nextDeviceRev())),
        Effect.mapError(deviceOpError("list")),
      );
    },

    [WS_METHODS.deviceConfigure]: (input) =>
      client
        .devicesConfigure({
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.agentAccessEnabled !== undefined
            ? { agent_access_enabled: input.agentAccessEnabled }
            : {}),
          ...(input.onboardingCompleted !== undefined
            ? { onboarding_completed: input.onboardingCompleted }
            : {}),
        })
        .pipe(
          Effect.map((raw) => toDeviceServiceState(raw, store.now(), nextDeviceRev())),
          Effect.mapError(deviceOpError("configure")),
        ),

    [WS_METHODS.deviceTestHost]: (input) =>
      client
        .devicesTestHost({
          id: input.id,
          label: input.label,
          target: input.target,
          ...(input.identityFile !== undefined ? { identity_file: input.identityFile } : {}),
          ...(input.port !== undefined ? { port: input.port } : {}),
        })
        .pipe(
          Effect.map((raw) => toDeviceHostSummary(raw, input.id, input.label)),
          Effect.mapError(deviceOpError("testHost")),
        ),

    [WS_METHODS.deviceOpen]: (input) =>
      client
        .deviceOpen(input.deviceId, {
          thread_id: input.threadId,
          host_id: input.hostId ?? LOCAL_DEVICE_HOST_ID,
          platform: input.platform,
          boot: input.boot ?? true,
        })
        .pipe(
          Effect.map((raw) => {
            const parsed = toDeviceSession(raw, store.now());
            return (
              parsed ?? {
                threadId: input.threadId,
                hostId: input.hostId ?? LOCAL_DEVICE_HOST_ID,
                deviceId: input.deviceId,
                platform: input.platform,
                openedAt: new Date(store.now()).toISOString(),
              }
            );
          }),
          Effect.mapError(deviceOpError("open")),
        ),

    [WS_METHODS.deviceClose]: (input) =>
      client
        .deviceClose(input.deviceId ?? "all", {
          thread_id: input.threadId,
          host_id: input.hostId ?? LOCAL_DEVICE_HOST_ID,
          shutdown: input.shutdown ?? false,
        })
        .pipe(Effect.asVoid, Effect.mapError(deviceOpError("close"))),

    [WS_METHODS.deviceShutdown]: (input) =>
      client
        .deviceShutdown(input.deviceId, {
          host_id: input.hostId ?? LOCAL_DEVICE_HOST_ID,
          platform: input.platform,
        })
        .pipe(Effect.asVoid, Effect.mapError(deviceOpError("shutdown"))),

    [WS_METHODS.deviceDetail]: (input) => {
      const hostId = input.hostId ?? LOCAL_DEVICE_HOST_ID;
      return client
        .deviceDetail(input.deviceId, { host_id: hostId })
        .pipe(
          Effect.map((raw) => toDeviceDetail(raw, input.deviceId, hostId, store.now())),
          Effect.mapError(deviceOpError("detail")),
        );
    },

    [WS_METHODS.deviceAction]: (input) => {
      const hostId = input.hostId ?? LOCAL_DEVICE_HOST_ID;
      return client
        .deviceAction(input.deviceId, {
          ...input,
          host_id: hostId,
        })
        .pipe(
          Effect.map((raw) => toDeviceDetail(raw, input.deviceId, hostId, store.now())),
          Effect.mapError(deviceOpError("action")),
        );
    },

    [WS_METHODS.subscribeDeviceState]: () =>
      rereading(
        client.devicesList().pipe(
          Effect.map((raw) => toDeviceServiceState(raw, store.now(), nextDeviceRev())),
          Effect.catch(() =>
            Effect.succeed(toDeviceServiceState({}, store.now(), nextDeviceRev())),
          ),
        ),
        (notify) =>
          store.listenEvents((event) => {
            if (event.event === "device_state_updated") notify();
          }),
      ),
  };
}
