import { Component, type ErrorInfo, type ReactNode } from "react";

import type { CrashGuard } from "./crashGuard";

// Errors thrown by Falq's own component under an extension's layer, with the props Falq gave it.
// They are not the extension's fault and go on to the app's own error handling.
const hostErrors = new WeakSet<object>();

interface HostErrorBoundaryState {
  readonly failed: boolean;
  readonly error: unknown;
}

/** Marks what is thrown below it as Falq's own, and lets it through. */
export class HostErrorBoundary extends Component<
  { readonly children?: ReactNode },
  HostErrorBoundaryState
> {
  override state: HostErrorBoundaryState = { failed: false, error: null };

  static getDerivedStateFromError(error: unknown): HostErrorBoundaryState {
    return { failed: true, error };
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const { error } = this.state;
    const marked = typeof error === "object" && error !== null ? error : new Error(String(error));
    hostErrors.add(marked);
    throw marked;
  }
}

export interface PluginErrorBoundaryProps {
  readonly extId: string;
  readonly bundleHash: string;
  /** What crashed, such as `chat.message` or `slot:sidebar.footer`. */
  readonly surface: string;
  /** `versionHash:retryNonce`. Nothing else makes a crashed boundary try again. */
  readonly resetKey: string;
  readonly crashGuard: CrashGuard;
  /** The next layer in, which ends at Falq's own component. */
  readonly fallback?: ReactNode;
  readonly children?: ReactNode;
}

interface PluginErrorBoundaryState {
  readonly failed: boolean;
  readonly error: unknown;
  readonly resetKey: string;
}

/** Draws `fallback` in place of an extension's component that threw, until `resetKey` changes. */
export class PluginErrorBoundary extends Component<
  PluginErrorBoundaryProps,
  PluginErrorBoundaryState
> {
  override state: PluginErrorBoundaryState = {
    failed: false,
    error: null,
    resetKey: this.props.resetKey,
  };

  static getDerivedStateFromError(error: unknown): Partial<PluginErrorBoundaryState> {
    return { failed: true, error };
  }

  static getDerivedStateFromProps(
    props: PluginErrorBoundaryProps,
    state: PluginErrorBoundaryState,
  ): PluginErrorBoundaryState | null {
    return props.resetKey === state.resetKey
      ? null
      : { failed: false, error: null, resetKey: props.resetKey };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    if (isHostError(error)) return;
    const { crashGuard, extId, bundleHash, surface } = this.props;
    crashGuard.recordCrash({ extId, bundleHash, surface }, error, info.componentStack ?? "");
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    if (isHostError(this.state.error)) throw this.state.error;
    return this.props.fallback ?? null;
  }
}

function isHostError(error: unknown): boolean {
  return typeof error === "object" && error !== null && hostErrors.has(error);
}
