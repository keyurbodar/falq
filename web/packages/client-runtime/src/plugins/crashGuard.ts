import type { Disposer } from "@falq/sdk";

import type { PluginRegistry } from "./registry.ts";

export const CRASH_WINDOW_MS = 10_000;
export const CRASH_LIMIT = 3;
const REPORT_DEBOUNCE_MS = 500;
const REPORT_DEDUPE_MS = 60_000;
const RECENT_LIMIT = 50;

/** The body of `POST /api/v1/extensions/errors`. */
export interface ExtensionErrorReport {
  readonly extId: string;
  readonly bundleHash: string;
  readonly surface: string;
  readonly message: string;
  readonly stack: string;
}

export interface RecentExtensionError extends ExtensionErrorReport {
  readonly atMs: number;
  readonly count: number;
}

export type SendErrorReport = (report: ExtensionErrorReport) => Promise<void>;

const reportKey = ({ extId, bundleHash, surface, message }: ExtensionErrorReport) =>
  JSON.stringify([extId, bundleHash, surface, message]);

/** Sends each distinct error once a minute at most, and keeps the latest for the inspector. */
export class ExtensionErrorReporter {
  readonly #send: SendErrorReport;
  readonly #pending = new Map<string, ExtensionErrorReport>();
  readonly #sentAt = new Map<string, number>();
  readonly #listeners = new Set<() => void>();
  #recent: readonly RecentExtensionError[] = [];
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(send: SendErrorReport) {
    this.#send = send;
  }

  readonly subscribe = (listener: () => void): Disposer => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  /** Newest first. */
  readonly getRecent = (): readonly RecentExtensionError[] => this.#recent;

  report(
    input: Omit<ExtensionErrorReport, "message" | "stack">,
    error: unknown,
    detail = "",
  ): void {
    const report: ExtensionErrorReport = {
      ...input,
      message: errorMessage(error).slice(0, 2_000),
      stack: `${error instanceof Error ? (error.stack ?? "") : ""}${detail}`.slice(0, 16_000),
    };
    const key = reportKey(report);
    const atMs = Date.now();
    const previous = this.#recent.find((recent) => reportKey(recent) === key);
    this.#recent = [
      { ...report, atMs, count: (previous?.count ?? 0) + 1 },
      ...this.#recent.filter((recent) => recent !== previous),
    ].slice(0, RECENT_LIMIT);
    for (const listener of Array.from(this.#listeners)) listener();

    for (const [sentKey, sentAt] of this.#sentAt) {
      if (atMs - sentAt >= REPORT_DEDUPE_MS) this.#sentAt.delete(sentKey);
    }
    if (this.#sentAt.has(key) || this.#pending.has(key)) return;
    this.#pending.set(key, report);
    this.#timer ??= setTimeout(() => this.flush(), REPORT_DEBOUNCE_MS);
  }

  flush(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    const reports = Array.from(this.#pending);
    this.#pending.clear();
    for (const [key, report] of reports) {
      this.#sentAt.set(key, Date.now());
      // An unreachable server must not turn one extension's error into another one. The next
      // occurrence tries again.
      this.#send(report).catch(() => this.#sentAt.delete(key));
    }
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  try {
    return String(error);
  } catch {
    return "Unknown error";
  }
}

/** Counts each extension's render crashes and quarantines it at the third within ten seconds. */
export class CrashGuard {
  readonly reporter: ExtensionErrorReporter;
  readonly #registry: PluginRegistry;
  readonly #crashes = new Map<string, { readonly hash: string; readonly times: number[] }>();

  constructor(registry: PluginRegistry, reporter: ExtensionErrorReporter) {
    this.#registry = registry;
    this.reporter = reporter;
  }

  recordCrash(
    crash: Omit<ExtensionErrorReport, "message" | "stack">,
    error: unknown,
    componentStack = "",
  ): void {
    this.reporter.report(crash, error, componentStack);
    const { extId, bundleHash } = crash;
    const now = Date.now();
    const previous = this.#crashes.get(extId);
    // A new version starts with a clean record.
    const times =
      previous?.hash === bundleHash
        ? previous.times.filter((time) => now - time < CRASH_WINDOW_MS)
        : [];
    times.push(now);
    this.#crashes.set(extId, { hash: bundleHash, times });
    if (times.length < CRASH_LIMIT) return;
    this.#crashes.delete(extId);
    this.#registry.quarantine(
      extId,
      `${times.length} crashes within ${CRASH_WINDOW_MS / 1_000} seconds, the last in ${crash.surface}: ${errorMessage(error)}`,
    );
  }
}

const BUNDLE_URL = /\/extensions\/ui\/([^/\s]+)\/([^/\s]+)\//;

/**
 * Reports errors React's boundaries never see, such as one in an event handler, when their stack
 * names an extension's bundle.
 */
export function reportUncaughtExtensionErrors(
  reporter: ExtensionErrorReporter,
  view: Window = window,
): Disposer {
  const report = (error: unknown, source = "") => {
    const stack = error instanceof Error ? (error.stack ?? "") : "";
    const [, extId, bundleHash] = BUNDLE_URL.exec(`${stack}\n${source}`) ?? [];
    if (extId === undefined || bundleHash === undefined) return;
    reporter.report({ extId: decodeURIComponent(extId), bundleHash, surface: "window" }, error);
  };
  const onError = (event: ErrorEvent) => report(event.error ?? event.message, event.filename);
  const onRejection = (event: PromiseRejectionEvent) => report(event.reason);
  view.addEventListener("error", onError);
  view.addEventListener("unhandledrejection", onRejection);
  return () => {
    view.removeEventListener("error", onError);
    view.removeEventListener("unhandledrejection", onRejection);
  };
}
