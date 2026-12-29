import {
  CredentialStore,
  EnvironmentRegistry,
  type ConnectionCatalogEntry,
} from "@falq/client-runtime/connection";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Platform } from "nitro-ui-core";

import { loadOrCreateDeviceId } from "../connection/backgroundActivity.ts";
import { platformFetch } from "../platform/globals.ts";
import {
  createHostBoundaryState,
  type HostProcessBoundaryState,
  reconcileHostBoundaryState,
} from "./hostBoundary.ts";

export const PHONE_CAPABILITY_NAMES = [
  "phone_screen",
  "phone_act",
  "phone_data",
  "phone_overlay",
  "phone_pin_shortcut",
] as const;

export type PhoneCapabilityName = (typeof PHONE_CAPABILITY_NAMES)[number];

export const PHONE_CAPABILITY_REFRESH_INTERVAL_MS = 30_000;
export const PHONE_RPC_POLL_INTERVAL_MS = 5_000;

/**
 * Optional runtime interface matching the native `FalqOS` Nitro HybridObject.
 * All methods are optional so tests and non-native platforms work without crashing.
 */
export interface FalqOsBridge {
  readonly canPinShortcuts?: () => boolean;
  readonly pinModeShortcut?: (modeId: string, label: string, subtitle: string) => boolean;
  readonly canDrawOverlays?: () => boolean;
  readonly showOverlay?: (modeId: string, label: string, expanded: boolean) => boolean;
  readonly hideOverlay?: () => void;
  readonly isOverlayVisible?: () => boolean;
  readonly setOverlayExpanded?: (expanded: boolean) => boolean;
  readonly isAccessibilityEnabled?: () => boolean;
  readonly getAccessibilityTreeJson?: () => Promise<string> | string;
  readonly tapNode?: (nodeId: number) => boolean;
  readonly scroll?: (direction: string) => boolean;
  readonly inputText?: (nodeId: number, text: string) => boolean;
  readonly globalAction?: (action: string) => boolean;
  readonly getGrantedCapabilitiesJson?: () => string;
  readonly readClipboard?: () => string | undefined;
  readonly writeClipboard?: (text: string) => boolean;
  readonly listCalendarEventsJson?: (hoursAhead: number) => Promise<string> | string;
  readonly getRecentNotificationsJson?: () => Promise<string> | string;
  readonly authenticateBiometric?: (title: string, subtitle: string) => Promise<boolean>;
  readonly queryModeDb?: (modeId: string, sql: string, paramsJson: string) => Promise<string> | string;
  readonly execModeDb?: (modeId: string, sql: string, paramsJson: string) => Promise<string> | string;
  readonly localDbQuery?: (modeId: string, sql: string, paramsJson: string) => Promise<string> | string;
  readonly localDbExec?: (modeId: string, sql: string, paramsJson: string) => Promise<string> | string;
  readonly installApk?: (localPath: string) => Promise<boolean> | boolean;
  readonly invoke?: (namespace: string, method: string, paramsJson: string) => Promise<string> | string;
}

declare global {
  var __FALQ_OS_BRIDGE__: FalqOsBridge | undefined;
}

interface GrantedOsCapsSnapshot {
  readonly overlay?: boolean;
  readonly accessibility?: boolean;
  readonly calendarRead?: boolean;
  readonly notifications?: boolean;
  readonly notificationListener?: boolean;
  readonly biometric?: boolean;
  readonly pinShortcut?: boolean;
  readonly defaultAssistant?: boolean;
}

export interface PhoneRpcRequestFrame {
  readonly request_id: string;
  readonly device_id: string;
  readonly tool: string;
  readonly args_json: string;
  readonly created_at_ms?: number;
}

export interface PhoneRpcReplyPayload {
  readonly request_id: string;
  readonly device_id: string;
  readonly ok: boolean;
  readonly result_json: string;
  readonly error: string;
}

export interface RegisterPhoneCapabilitiesParams {
  readonly httpBaseUrl: string;
  readonly bearerToken?: string | null;
  readonly deviceId?: string;
  readonly platform?: "android" | "ios";
  readonly capabilities?: readonly PhoneCapabilityName[];
  readonly falqOs?: FalqOsBridge | null;
  readonly fetchFn?: typeof globalThis.fetch;
}

export interface RegisterPhoneCapabilitiesResult {
  readonly ok: boolean;
  readonly status: number;
  readonly capabilities: readonly PhoneCapabilityName[];
}

export interface PhoneRpcContext {
  readonly httpBaseUrl: string;
  readonly bearerToken?: string | null;
  readonly deviceId?: string;
  readonly falqOs?: FalqOsBridge | null;
  readonly fetchFn?: typeof globalThis.fetch;
}

export interface PhoneRpcHandleResult {
  readonly handled: boolean;
  readonly posted: boolean;
  readonly requestId?: string;
  readonly tool?: string;
  readonly reply?: PhoneRpcReplyPayload;
}

export interface PollPhoneRpcParams {
  readonly httpBaseUrl: string;
  readonly bearerToken?: string | null;
  readonly deviceId?: string;
  readonly falqOs?: FalqOsBridge | null;
  readonly fetchFn?: typeof globalThis.fetch;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const PHONE_CAPABILITY_SET: ReadonlySet<string> = new Set<string>(PHONE_CAPABILITY_NAMES);

function isPhoneCapabilityName(value: string): value is PhoneCapabilityName {
  return PHONE_CAPABILITY_SET.has(value);
}

function normalizedBaseUrl(httpBaseUrl: string): string {
  return httpBaseUrl.replace(/\/+$/, "");
}

function buildAuthHeaders(bearerToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const trimmed = bearerToken?.trim();
  if (trimmed) {
    headers["Authorization"] = `Bearer ${trimmed}`;
  }
  return headers;
}

function resolveDeviceId(explicit?: string): string {
  const trimmed = explicit?.trim();
  if (trimmed) return trimmed;
  try {
    return loadOrCreateDeviceId();
  } catch {
    return "ephemeral-mobile-device";
  }
}

function resolvePlatform(explicit?: "android" | "ios"): "android" | "ios" {
  if (explicit) return explicit;
  return Platform.OS === "android" ? "android" : "ios";
}

/**
 * Safely resolves a linked `FalqOS` native module from global runtime hooks without crashing
 * in Node/Vitest or non-Android builds where the native module is absent.
 */
export function getFalqOsBridge(): FalqOsBridge | null {
  const fromBridge = globalThis.__FALQ_OS_BRIDGE__;
  if (fromBridge && typeof fromBridge === "object") {
    return fromBridge;
  }
  const fromNative = (globalThis as { readonly __FALQ_OS_NATIVE__?: unknown }).__FALQ_OS_NATIVE__;
  if (fromNative && typeof fromNative === "object") {
    return fromNative as FalqOsBridge;
  }
  return null;
}

function readGrantedCapabilities(falqOs: FalqOsBridge): GrantedOsCapsSnapshot | null {
  if (typeof falqOs.getGrantedCapabilitiesJson !== "function") return null;
  try {
    const raw = falqOs.getGrantedCapabilitiesJson();
    if (typeof raw !== "string" || raw.trim().length === 0) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    return {
      ...(typeof parsed.overlay === "boolean" ? { overlay: parsed.overlay } : {}),
      ...(typeof parsed.accessibility === "boolean" ? { accessibility: parsed.accessibility } : {}),
      ...(typeof parsed.calendarRead === "boolean" ? { calendarRead: parsed.calendarRead } : {}),
      ...(typeof parsed.notifications === "boolean" ? { notifications: parsed.notifications } : {}),
      ...(typeof parsed.notificationListener === "boolean"
        ? { notificationListener: parsed.notificationListener }
        : {}),
      ...(typeof parsed.biometric === "boolean" ? { biometric: parsed.biometric } : {}),
      ...(typeof parsed.pinShortcut === "boolean" ? { pinShortcut: parsed.pinShortcut } : {}),
      ...(typeof parsed.defaultAssistant === "boolean"
        ? { defaultAssistant: parsed.defaultAssistant }
        : {}),
    };
  } catch {
    return null;
  }
}

function safeBoolCall(fn: (() => boolean) | undefined): boolean {
  if (typeof fn !== "function") return false;
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

/**
 * Inspects the linked `FalqOS` bridge and returns only the `phone_*` MCP tools supported
 * right now. Returns `[]` when `FalqOS` is absent so the server advertises 0 phone tools.
 */
export function getAvailablePhoneCapabilities(
  falqOs: FalqOsBridge | null = getFalqOsBridge(),
): readonly PhoneCapabilityName[] {
  if (!falqOs) return [];
  const granted = readGrantedCapabilities(falqOs);
  const caps: PhoneCapabilityName[] = [];

  const accessibilityReady =
    granted?.accessibility ?? safeBoolCall(falqOs.isAccessibilityEnabled);

  if (accessibilityReady && typeof falqOs.getAccessibilityTreeJson === "function") {
    caps.push("phone_screen");
  }
  if (
    accessibilityReady &&
    (typeof falqOs.tapNode === "function" ||
      typeof falqOs.inputText === "function" ||
      typeof falqOs.scroll === "function" ||
      typeof falqOs.globalAction === "function")
  ) {
    caps.push("phone_act");
  }
  if (
    typeof falqOs.readClipboard === "function" ||
    granted?.calendarRead === true ||
    granted?.notifications === true ||
    granted?.notificationListener === true ||
    typeof falqOs.listCalendarEventsJson === "function" ||
    typeof falqOs.getRecentNotificationsJson === "function"
  ) {
    caps.push("phone_data");
  }
  const overlayReady = granted?.overlay ?? safeBoolCall(falqOs.canDrawOverlays);
  if (overlayReady && typeof falqOs.showOverlay === "function") {
    caps.push("phone_overlay");
  }
  const shortcutReady = granted?.pinShortcut ?? safeBoolCall(falqOs.canPinShortcuts);
  if (shortcutReady && typeof falqOs.pinModeShortcut === "function") {
    caps.push("phone_pin_shortcut");
  }

  return caps;
}

/**
 * Registers this device's available `FalqOS` phone MCP capabilities via
 * `POST /api/v1/phone/capabilities` with Bearer authentication.
 */
export async function registerPhoneCapabilities(
  params: RegisterPhoneCapabilitiesParams,
): Promise<RegisterPhoneCapabilitiesResult> {
  const base = normalizedBaseUrl(params.httpBaseUrl);
  const falqOs = params.falqOs === undefined ? getFalqOsBridge() : params.falqOs;
  const rawCaps = params.capabilities ?? getAvailablePhoneCapabilities(falqOs);
  const capabilities = rawCaps.filter(isPhoneCapabilityName);
  if (!base) {
    return { ok: false, status: 0, capabilities };
  }
  const fetcher = params.fetchFn ?? platformFetch;
  try {
    const response = await fetcher(`${base}/api/v1/phone/capabilities`, {
      method: "POST",
      headers: buildAuthHeaders(params.bearerToken),
      body: JSON.stringify({
        device_id: resolveDeviceId(params.deviceId),
        platform: resolvePlatform(params.platform),
        capabilities,
      }),
    });
    return { ok: response.ok, status: response.status, capabilities };
  } catch {
    return { ok: false, status: 0, capabilities };
  }
}

function tryDecodeRequestObject(value: unknown, depth = 0): PhoneRpcRequestFrame | null {
  if (depth > 4) return null;
  if (typeof value === "string") {
    try {
      return tryDecodeRequestObject(JSON.parse(value), depth + 1);
    } catch {
      return null;
    }
  }
  if (!isRecord(value)) return null;

  if (typeof value.request_id === "string" && typeof value.tool === "string") {
    const requestId = value.request_id.trim();
    const tool = value.tool.trim();
    if (!requestId || !tool) return null;
    const deviceId = typeof value.device_id === "string" ? value.device_id.trim() : "";
    const argsJson =
      typeof value.args_json === "string"
        ? value.args_json
        : value.args !== undefined
          ? JSON.stringify(value.args)
          : "{}";
    const createdAtMs =
      typeof value.created_at_ms === "number" && Number.isFinite(value.created_at_ms)
        ? value.created_at_ms
        : undefined;
    return {
      request_id: requestId,
      device_id: deviceId,
      tool,
      args_json: argsJson,
      ...(createdAtMs === undefined ? {} : { created_at_ms: createdAtMs }),
    };
  }

  const envelopeKind = value.event ?? value.type ?? value.kind ?? value.name ?? value.method;
  if (envelopeKind === "phone_rpc_request") {
    for (const key of ["data", "payload", "params", "request"]) {
      const nested = tryDecodeRequestObject(value[key], depth + 1);
      if (nested) return nested;
    }
  }

  for (const key of ["data", "payload", "params", "message"]) {
    if (value[key] !== undefined) {
      const nested = tryDecodeRequestObject(value[key], depth + 1);
      if (nested) return nested;
    }
  }

  return null;
}

/** Extracts a `PhoneRpcRequestFrame` from a WS frame, envelope, JSON string, or raw object. */
export function parsePhoneRpcRequest(event: unknown): PhoneRpcRequestFrame | null {
  return tryDecodeRequestObject(event, 0);
}

function parseArgsRecord(argsJson: string): Record<string, unknown> {
  if (!argsJson || argsJson.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(argsJson);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseNodeId(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return null;
}

function parseJsonArraySafe(raw: string | undefined): readonly unknown[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function inferSwipeDirection(args: Record<string, unknown>): string {
  if (typeof args.direction === "string" && args.direction.trim().length > 0) {
    return args.direction.trim().toLowerCase();
  }
  const fromX = typeof args.from_x === "number" ? args.from_x : 0;
  const toX = typeof args.to_x === "number" ? args.to_x : 0;
  const fromY = typeof args.from_y === "number" ? args.from_y : 0;
  const toY = typeof args.to_y === "number" ? args.to_y : 0;
  const dx = toX - fromX;
  const dy = toY - fromY;
  if (Math.abs(dy) >= Math.abs(dx)) {
    return dy < 0 ? "down" : "up";
  }
  return dx < 0 ? "right" : "left";
}

function extractModeIdFromRoute(route: string): string | null {
  const match = /^\/?mode\/([^/?#]+)/i.exec(route.trim());
  return match?.[1] ? match[1] : null;
}

type ToolDispatchOutcome =
  | { readonly ok: true; readonly result: Record<string, unknown> }
  | { readonly ok: false; readonly error: string };

async function dispatchPhoneTool(
  tool: string,
  args: Record<string, unknown>,
  falqOs: FalqOsBridge | null,
): Promise<ToolDispatchOutcome> {
  if (!falqOs) {
    return { ok: false, error: "FalqOS native bridge is unavailable on this device." };
  }

  switch (tool) {
    case "phone_screen": {
      if (typeof falqOs.getAccessibilityTreeJson !== "function") {
        return { ok: false, error: "FalqOS.getAccessibilityTreeJson is not available." };
      }
      const enabled =
        typeof falqOs.isAccessibilityEnabled === "function"
          ? safeBoolCall(falqOs.isAccessibilityEnabled)
          : true;
      if (!enabled) {
        return { ok: false, error: "Android accessibility service is not enabled." };
      }
      const nodes = parseJsonArraySafe(await falqOs.getAccessibilityTreeJson());
      return {
        ok: true,
        result: {
          ok: true,
          tool: "phone_screen",
          accessibility_enabled: true,
          node_count: nodes.length,
          nodes,
        },
      };
    }

    case "phone_act": {
      const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
      if (!action) {
        return { ok: false, error: "phone_act requires an 'action' field." };
      }
      if (action === "tap_node" || (action === "tap" && args.node_id !== undefined)) {
        const nodeId = parseNodeId(args.node_id);
        if (nodeId === null) {
          return { ok: false, error: "phone_act tap_node requires a numeric 'node_id'." };
        }
        if (typeof falqOs.tapNode !== "function") {
          return { ok: false, error: "FalqOS.tapNode is not available." };
        }
        const tapped = falqOs.tapNode(nodeId);
        return tapped
          ? { ok: true, result: { ok: true, action, node_id: nodeId } }
          : { ok: false, error: `Failed to tap accessibility node ${nodeId}.` };
      }
      if (action === "tap") {
        if (typeof falqOs.invoke === "function") {
          const raw = await falqOs.invoke("accessibility", "tap", JSON.stringify(args));
          return {
            ok: true,
            result: { ok: true, action: "tap", raw: raw ? JSON.parse(raw) : null },
          };
        }
        return {
          ok: false,
          error: "Coordinate tap is not supported without a node_id or FalqOS.invoke.",
        };
      }
      if (action === "type") {
        const nodeId = parseNodeId(args.node_id);
        const text = typeof args.text === "string" ? args.text : null;
        if (nodeId === null || text === null) {
          return { ok: false, error: "phone_act type requires 'node_id' and 'text'." };
        }
        if (typeof falqOs.inputText !== "function") {
          return { ok: false, error: "FalqOS.inputText is not available." };
        }
        const typed = falqOs.inputText(nodeId, text);
        return typed
          ? { ok: true, result: { ok: true, action: "type", node_id: nodeId } }
          : { ok: false, error: `Failed to input text into node ${nodeId}.` };
      }
      if (action === "swipe" || action === "scroll") {
        if (typeof falqOs.scroll !== "function") {
          return { ok: false, error: "FalqOS.scroll is not available." };
        }
        const direction = inferSwipeDirection(args);
        const scrolled = falqOs.scroll(direction);
        return scrolled
          ? { ok: true, result: { ok: true, action, direction } }
          : { ok: false, error: `Failed to scroll '${direction}'.` };
      }
      if (action === "back" || action === "home" || action === "recents" || action === "notifications") {
        if (typeof falqOs.globalAction !== "function") {
          return { ok: false, error: "FalqOS.globalAction is not available." };
        }
        const performed = falqOs.globalAction(action);
        return performed
          ? { ok: true, result: { ok: true, action } }
          : { ok: false, error: `Failed to execute global action '${action}'.` };
      }
      if (action === "open_app") {
        if (typeof falqOs.invoke === "function") {
          const raw = await falqOs.invoke("intents", "open_app", JSON.stringify(args));
          return {
            ok: true,
            result: { ok: true, action: "open_app", raw: raw ? JSON.parse(raw) : null },
          };
        }
        return { ok: false, error: "phone_act open_app is not available on this FalqOS build." };
      }
      return { ok: false, error: `Unsupported phone_act action '${action}'.` };
    }

    case "phone_data": {
      const kind = typeof args.kind === "string" ? args.kind.trim().toLowerCase() : "";
      const limit =
        typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0
          ? Math.trunc(args.limit)
          : undefined;
      if (!kind) {
        return { ok: false, error: "phone_data requires a 'kind' field." };
      }
      if (kind === "clipboard") {
        if (typeof falqOs.readClipboard !== "function") {
          return { ok: false, error: "FalqOS.readClipboard is not available." };
        }
        const text = falqOs.readClipboard();
        return { ok: true, result: { ok: true, kind: "clipboard", text: text ?? null } };
      }
      if (kind === "calendar") {
        if (typeof falqOs.listCalendarEventsJson !== "function") {
          return { ok: false, error: "FalqOS.listCalendarEventsJson is not available." };
        }
        const hoursAhead =
          typeof args.hours_ahead === "number" && Number.isFinite(args.hours_ahead)
            ? args.hours_ahead
            : 24;
        const events = parseJsonArraySafe(await falqOs.listCalendarEventsJson(hoursAhead));
        const sliced = limit === undefined ? events : events.slice(0, limit);
        return { ok: true, result: { ok: true, kind: "calendar", items: sliced } };
      }
      if (kind === "notifications") {
        if (typeof falqOs.getRecentNotificationsJson !== "function") {
          return { ok: false, error: "FalqOS.getRecentNotificationsJson is not available." };
        }
        const items = parseJsonArraySafe(await falqOs.getRecentNotificationsJson());
        const sliced = limit === undefined ? items : items.slice(0, limit);
        return { ok: true, result: { ok: true, kind: "notifications", items: sliced } };
      }
      if (typeof falqOs.invoke === "function") {
        const raw = await falqOs.invoke(kind, "query", JSON.stringify(args));
        return {
          ok: true,
          result: { ok: true, kind, data: raw ? JSON.parse(raw) : null },
        };
      }
      return { ok: false, error: `phone_data kind '${kind}' is not available on this device.` };
    }

    case "phone_overlay": {
      const id = typeof args.id === "string" && args.id.trim().length > 0 ? args.id.trim() : "falq";
      const visible = args.visible === true;
      if (!visible) {
        if (typeof falqOs.hideOverlay !== "function") {
          return { ok: false, error: "FalqOS.hideOverlay is not available." };
        }
        falqOs.hideOverlay();
        return { ok: true, result: { ok: true, id, visible: false } };
      }
      if (typeof falqOs.showOverlay !== "function") {
        return { ok: false, error: "FalqOS.showOverlay is not available." };
      }
      const payload = isRecord(args.payload) ? args.payload : {};
      const modeId =
        typeof args.mode_id === "string" && args.mode_id.trim().length > 0
          ? args.mode_id.trim()
          : typeof payload.mode_id === "string" && payload.mode_id.trim().length > 0
            ? payload.mode_id.trim()
            : id;
      const label =
        typeof args.label === "string" && args.label.trim().length > 0
          ? args.label.trim()
          : typeof payload.label === "string" && payload.label.trim().length > 0
            ? payload.label.trim()
            : typeof payload.title === "string" && payload.title.trim().length > 0
              ? payload.title.trim()
              : id;
      const expanded = args.expanded === true || payload.expanded === true;
      const shown = falqOs.showOverlay(modeId, label, expanded);
      return shown
        ? { ok: true, result: { ok: true, id, mode_id: modeId, label, visible: true, expanded } }
        : { ok: false, error: "Failed to show overlay (overlay permission may be disabled)." };
    }

    case "phone_pin_shortcut": {
      if (typeof falqOs.pinModeShortcut !== "function") {
        return { ok: false, error: "FalqOS.pinModeShortcut is not available." };
      }
      const id = typeof args.id === "string" ? args.id.trim() : "";
      const route = typeof args.route === "string" ? args.route.trim() : "";
      const shortLabel =
        typeof args.short_label === "string" && args.short_label.trim().length > 0
          ? args.short_label.trim()
          : typeof args.label === "string" && args.label.trim().length > 0
            ? args.label.trim()
            : id;
      if (!shortLabel) {
        return { ok: false, error: "phone_pin_shortcut requires 'short_label' or 'id'." };
      }
      const modeId =
        (typeof args.mode_id === "string" && args.mode_id.trim().length > 0
          ? args.mode_id.trim()
          : null) ??
        extractModeIdFromRoute(route) ??
        id;
      if (!modeId) {
        return { ok: false, error: "phone_pin_shortcut requires 'id', 'mode_id', or a /mode/<id> route." };
      }
      const subtitle =
        typeof args.long_label === "string" && args.long_label.trim().length > 0
          ? args.long_label.trim()
          : typeof args.subtitle === "string" && args.subtitle.trim().length > 0
            ? args.subtitle.trim()
            : route;
      const pinned = falqOs.pinModeShortcut(modeId, shortLabel, subtitle);
      return pinned
        ? { ok: true, result: { ok: true, mode_id: modeId, short_label: shortLabel, subtitle } }
        : { ok: false, error: "Launcher rejected or does not support pinned shortcuts." };
    }

    default:
      return { ok: false, error: `Unknown phone RPC tool '${tool}'.` };
  }
}

async function postPhoneRpcReply(
  reply: PhoneRpcReplyPayload,
  ctx: PhoneRpcContext,
): Promise<boolean> {
  const base = normalizedBaseUrl(ctx.httpBaseUrl);
  if (!base) return false;
  const fetcher = ctx.fetchFn ?? platformFetch;
  try {
    const response = await fetcher(`${base}/api/v1/phone/rpc/reply`, {
      method: "POST",
      headers: buildAuthHeaders(ctx.bearerToken),
      body: JSON.stringify(reply),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Dispatches an incoming `phone_rpc_request` frame (`phone_screen`, `phone_act`, `phone_data`,
 * `phone_overlay`, `phone_pin_shortcut`) to `FalqOS` and posts the JSON reply to
 * `POST /api/v1/phone/rpc/reply`.
 */
export async function handlePhoneRpcRequest(
  event: unknown,
  ctx: PhoneRpcContext,
): Promise<PhoneRpcHandleResult> {
  const request = parsePhoneRpcRequest(event);
  if (!request) {
    return { handled: false, posted: false };
  }

  const localDeviceId = ctx.deviceId?.trim();
  if (localDeviceId && request.device_id && request.device_id !== localDeviceId) {
    return { handled: false, posted: false, requestId: request.request_id, tool: request.tool };
  }

  const falqOs = ctx.falqOs === undefined ? getFalqOsBridge() : ctx.falqOs;
  const args = parseArgsRecord(request.args_json);

  let outcome: ToolDispatchOutcome;
  try {
    outcome = await dispatchPhoneTool(request.tool, args, falqOs);
  } catch (error) {
    outcome = {
      ok: false,
      error: error instanceof Error ? error.message || error.name : String(error),
    };
  }

  const reply: PhoneRpcReplyPayload = outcome.ok
    ? {
        request_id: request.request_id,
        device_id: localDeviceId || request.device_id || resolveDeviceId(),
        ok: true,
        result_json: JSON.stringify(outcome.result),
        error: "",
      }
    : {
        request_id: request.request_id,
        device_id: localDeviceId || request.device_id || resolveDeviceId(),
        ok: false,
        result_json: "",
        error: outcome.error,
      };

  const posted = await postPhoneRpcReply(reply, ctx);
  return {
    handled: true,
    posted,
    requestId: request.request_id,
    tool: request.tool,
    reply,
  };
}

/**
 * Polls `GET /api/v1/phone/rpc/poll?device_id=...` once for queued reverse RPC requests,
 * dispatches each one via `handlePhoneRpcRequest`, and returns the handle results.
 */
export async function pollPhoneRpcOnce(
  params: PollPhoneRpcParams,
): Promise<readonly PhoneRpcHandleResult[]> {
  const base = normalizedBaseUrl(params.httpBaseUrl);
  if (!base) return [];
  const deviceId = resolveDeviceId(params.deviceId);
  const fetcher = params.fetchFn ?? platformFetch;
  try {
    const response = await fetcher(
      `${base}/api/v1/phone/rpc/poll?device_id=${encodeURIComponent(deviceId)}`,
      {
        method: "GET",
        headers: buildAuthHeaders(params.bearerToken),
      },
    );
    if (!response.ok) return [];
    const payload: unknown = await response.json();
    const rawList: readonly unknown[] = Array.isArray(payload)
      ? payload
      : isRecord(payload) && Array.isArray(payload.requests)
        ? payload.requests
        : [];
    const results: PhoneRpcHandleResult[] = [];
    for (const item of rawList) {
      const result = await handlePhoneRpcRequest(item, {
        httpBaseUrl: base,
        bearerToken: params.bearerToken,
        deviceId,
        falqOs: params.falqOs,
        fetchFn: fetcher,
      });
      if (result.handled) {
        results.push(result);
      }
    }
    return results;
  } catch {
    return [];
  }
}

interface StartPhoneRpcBridgeParams {
  readonly httpBaseUrl: string;
  readonly bearerToken?: string | null;
  readonly deviceId?: string;
  readonly falqOs?: FalqOsBridge | null;
  readonly fetchFn?: typeof globalThis.fetch;
  readonly capabilityRefreshMs?: number;
  readonly pollIntervalMs?: number;
}

const liveWsOrigins = new Set<string>();
const wsStateListeners = new Set<(baseUrl: string, connected: boolean) => void>();

function normalizeWsBaseUrl(httpBaseUrl: string): string {
  return httpBaseUrl.trim().replace(/\/+$/, "");
}

/** Reports whether the Falq `/ws` connection for `httpBaseUrl` is currently live. */
export function isPhoneRpcWsConnected(httpBaseUrl: string): boolean {
  return liveWsOrigins.has(normalizeWsBaseUrl(httpBaseUrl));
}

const hostBoundaryStates = new Map<string, HostProcessBoundaryState>();

/** Returns the 3-state host liveness / contact boundary for `httpBaseUrl`. */
export function getPhoneRpcHostBoundaryState(httpBaseUrl: string): HostProcessBoundaryState {
  const key = normalizeWsBaseUrl(httpBaseUrl);
  return (
    hostBoundaryStates.get(key) ??
    createHostBoundaryState(key, {
      contactState: liveWsOrigins.has(key) ? "live" : "unverifiable",
      reportedLive: liveWsOrigins.has(key) ? true : null,
    })
  );
}

/** Updates `/ws` liveness for `httpBaseUrl` so reverse-RPC HTTP polling pauses while `/ws` is live. */
export function setPhoneRpcWsConnected(httpBaseUrl: string, connected: boolean): void {
  const key = normalizeWsBaseUrl(httpBaseUrl);
  const had = liveWsOrigins.has(key);
  if (connected) {
    liveWsOrigins.add(key);
  } else {
    liveWsOrigins.delete(key);
  }
  const prev =
    hostBoundaryStates.get(key) ??
    createHostBoundaryState(key, {
      contactState: had ? "live" : "unverifiable",
      reportedLive: had ? true : null,
    });
  hostBoundaryStates.set(
    key,
    reconcileHostBoundaryState(prev, {
      contactState: connected ? "live" : "unverifiable",
      reportedLive: connected ? true : null,
    }),
  );
  if (had !== connected) {
    for (const listener of wsStateListeners) listener(key, connected);
  }
}

export function startPhoneRpcBridgeForEnv(params: StartPhoneRpcBridgeParams): () => void {
  const deviceId = resolveDeviceId(params.deviceId);
  const baseKey = normalizeWsBaseUrl(params.httpBaseUrl);
  const pollIntervalMs = params.pollIntervalMs ?? PHONE_RPC_POLL_INTERVAL_MS;
  let stopped = false;
  let pollInFlight = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const refreshCaps = () => {
    if (stopped) return;
    void registerPhoneCapabilities({
      httpBaseUrl: params.httpBaseUrl,
      bearerToken: params.bearerToken,
      deviceId,
      falqOs: params.falqOs,
      fetchFn: params.fetchFn,
    });
  };

  const poll = () => {
    if (stopped || pollInFlight) return;
    pollInFlight = true;
    void pollPhoneRpcOnce({
      httpBaseUrl: params.httpBaseUrl,
      bearerToken: params.bearerToken,
      deviceId,
      falqOs: params.falqOs,
      fetchFn: params.fetchFn,
    }).finally(() => {
      pollInFlight = false;
    });
  };

  const syncPollTimer = (connected: boolean, catchUpOnConnect: boolean) => {
    if (stopped) return;
    if (connected) {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      // Single catch-up poll on connect/reconnect; steady-state requests arrive live over `/ws`.
      if (catchUpOnConnect) poll();
      return;
    }
    if (pollTimer === null) {
      pollTimer = setInterval(poll, pollIntervalMs);
    }
  };

  const onWsStateChange = (changedBase: string, connected: boolean) => {
    if (changedBase !== baseKey) return;
    syncPollTimer(connected, connected);
  };
  wsStateListeners.add(onWsStateChange);

  refreshCaps();
  // Single initial catch-up poll; only run periodic polling when `/ws` is disconnected.
  poll();
  syncPollTimer(isPhoneRpcWsConnected(baseKey), false);

  const capTimer = setInterval(
    refreshCaps,
    params.capabilityRefreshMs ?? PHONE_CAPABILITY_REFRESH_INTERVAL_MS,
  );

  return () => {
    stopped = true;
    wsStateListeners.delete(onWsStateChange);
    clearInterval(capTimer);
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };
}

function bearerEntryHttpBaseUrl(entry: ConnectionCatalogEntry): string | null {
  if (!entry.enabled) return null;
  if (
    entry.target._tag === "BearerConnectionTarget" &&
    Option.isSome(entry.profile) &&
    entry.profile.value._tag === "BearerConnectionProfile"
  ) {
    return entry.profile.value.httpBaseUrl;
  }
  return null;
}

/**
 * Effect Layer that watches connected `BearerConnectionTarget` environments, periodically
 * registers available `FalqOS` capabilities via `POST /api/v1/phone/capabilities`, and polls
 * queued reverse RPC requests for dispatch.
 */
export const layerPhoneRpcBridge = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const credentialStore = yield* CredentialStore.ConnectionCredentialStore;
    const active = new Map<EnvironmentId, { readonly key: string; readonly stop: () => void }>();

    const reconcile = (entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>) =>
      Effect.gen(function* () {
        const nextIds = new Set<EnvironmentId>();
        for (const [environmentId, entry] of entries) {
          const httpBaseUrl = bearerEntryHttpBaseUrl(entry);
          if (httpBaseUrl === null || entry.target._tag !== "BearerConnectionTarget") continue;
          nextIds.add(environmentId);

          let bearerToken: string | null = null;
          const cred = yield* credentialStore
            .get(entry.target.connectionId)
            .pipe(Effect.catch(() => Effect.succeed(Option.none())));
          if (Option.isSome(cred)) {
            bearerToken =
              cred.value._tag === "BearerConnectionCredential"
                ? cred.value.token
                : cred.value.accessToken;
          }

          const key = `${httpBaseUrl}|${bearerToken ?? ""}`;
          const existing = active.get(environmentId);
          if (existing?.key === key) continue;
          existing?.stop();
          const stop = startPhoneRpcBridgeForEnv({ httpBaseUrl, bearerToken });
          active.set(environmentId, { key, stop });
        }

        for (const [environmentId, running] of active) {
          if (!nextIds.has(environmentId)) {
            running.stop();
            active.delete(environmentId);
          }
        }
      });

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const running of active.values()) running.stop();
        active.clear();
      }),
    );

    const initial = yield* SubscriptionRef.get(registry.entries);
    yield* reconcile(initial);

    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach((entries) => reconcile(entries)),
      Effect.forkScoped,
    );
  }),
);
