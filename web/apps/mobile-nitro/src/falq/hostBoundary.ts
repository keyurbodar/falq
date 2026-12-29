/**
 * Strict 3-state host liveness & 4-state host contact boundary for Android/mobile-nitro.
 *
 * Core invariant: when a server or node connection drops (`contactState === "unverifiable"`
 * or `"refused"`), Android keeps the last verified state visibly marked stale/reconnecting
 * and NEVER falsely folds running agents into `"exited"`.
 */

export type HostLivenessVerdict = "live" | "exited" | "unverifiable";

export type HostContactState = "live" | "unverifiable" | "refused" | "retired";

export interface HostProcessBoundaryState {
  readonly hostId: string;
  readonly contactState: HostContactState;
  /** Current liveness verdict. Never `"exited"` unless confirmed while contact is `"live"`. */
  readonly verdict: HostLivenessVerdict;
  /** Last confirmed verdict observed while `contactState === "live"`. */
  readonly lastVerifiedVerdict: "live" | "exited" | null;
  readonly lastVerifiedAtMs: number | null;
  readonly stale: boolean;
  readonly reason?: string;
}

export interface HostBoundaryBadge {
  readonly label: string;
  readonly tone: "success" | "warning" | "danger" | "neutral";
  readonly isStale: boolean;
}

/**
 * Resolves a process liveness verdict strictly from the host contact state and an optional
 * probe result (`reportedLive`).
 *
 * - If `contactState` is `"unverifiable"` or `"refused"`, ALWAYS returns `"unverifiable"`
 *   (never folds to `"exited"`).
 * - If `contactState` is `"retired"`, returns `"unverifiable"` unless explicitly confirmed exited.
 * - Only when `contactState === "live"` can `reportedLive === false` yield `"exited"`.
 */
export function resolveProcessLiveness(
  contactState: HostContactState,
  reportedLive: boolean | null | undefined,
): HostLivenessVerdict {
  if (contactState !== "live") {
    return "unverifiable";
  }
  if (reportedLive === true) return "live";
  if (reportedLive === false) return "exited";
  return "unverifiable";
}

export function createHostBoundaryState(
  hostId: string,
  initial: {
    readonly contactState?: HostContactState;
    readonly reportedLive?: boolean | null;
    readonly nowMs?: number;
    readonly reason?: string;
  } = {},
): HostProcessBoundaryState {
  const contactState = initial.contactState ?? "unverifiable";
  const verdict = resolveProcessLiveness(contactState, initial.reportedLive);
  const verified = contactState === "live" && (verdict === "live" || verdict === "exited");
  return {
    hostId,
    contactState,
    verdict,
    lastVerifiedVerdict: verified ? verdict : null,
    lastVerifiedAtMs: verified ? (initial.nowMs ?? Date.now()) : null,
    stale: contactState !== "live",
    ...(initial.reason ? { reason: initial.reason } : {}),
  };
}

/**
 * Reconciles a new host contact/probe observation with the previous state.
 * Preserves `lastVerifiedVerdict` & `lastVerifiedAtMs` whenever contact becomes `"unverifiable"`
 * or `"refused"`, marking `stale: true` and `verdict: "unverifiable"` without ever reporting
 * a previously `"live"` agent as `"exited"`.
 */
export function reconcileHostBoundaryState(
  prev: HostProcessBoundaryState,
  update: {
    readonly contactState: HostContactState;
    readonly reportedLive?: boolean | null;
    readonly nowMs?: number;
    readonly reason?: string;
  },
): HostProcessBoundaryState {
  const verdict = resolveProcessLiveness(update.contactState, update.reportedLive);
  if (update.contactState === "live" && (verdict === "live" || verdict === "exited")) {
    return {
      hostId: prev.hostId,
      contactState: "live",
      verdict,
      lastVerifiedVerdict: verdict,
      lastVerifiedAtMs: update.nowMs ?? Date.now(),
      stale: false,
      ...(update.reason ? { reason: update.reason } : {}),
    };
  }
  return {
    hostId: prev.hostId,
    contactState: update.contactState,
    verdict: "unverifiable",
    lastVerifiedVerdict: prev.lastVerifiedVerdict,
    lastVerifiedAtMs: prev.lastVerifiedAtMs,
    stale: true,
    ...(update.reason ? { reason: update.reason } : {}),
  };
}

/** Formats a user-facing status badge that clearly distinguishes stale/reconnecting from exited. */
export function formatHostBoundaryBadge(state: HostProcessBoundaryState): HostBoundaryBadge {
  if (state.contactState === "live") {
    if (state.verdict === "live") {
      return { label: "Live", tone: "success", isStale: false };
    }
    if (state.verdict === "exited") {
      return { label: "Exited", tone: "neutral", isStale: false };
    }
    return { label: "Checking…", tone: "warning", isStale: true };
  }
  if (state.contactState === "refused") {
    return { label: "Connection refused (stale)", tone: "danger", isStale: true };
  }
  if (state.contactState === "retired") {
    return { label: "Host retired (unverifiable)", tone: "neutral", isStale: true };
  }
  if (state.lastVerifiedVerdict === "live") {
    return { label: "Reconnecting (last seen live)", tone: "warning", isStale: true };
  }
  return { label: "Unverifiable (reconnecting)", tone: "warning", isStale: true };
}
