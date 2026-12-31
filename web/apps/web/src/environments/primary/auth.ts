import {
  markedTextEnglish,
  type MarkedText,
  thrownErrorMessage,
} from "@falq/client-runtime/errors";
import { falqSessionState } from "@falq/client-runtime/falq";
import type { AuthSessionState } from "@falq/contracts/auth";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@falq/contracts/ipc";
import * as Schema from "effect/Schema";

import {
  getPairingTokenFromUrl,
  stripPairingTokenFromUrl as stripPairingTokenUrl,
} from "@falq/shared/remote";

import {
  clearStoredAccessKey,
  readPrimaryBearerToken,
  readStoredAccessKey,
  storeAccessKey,
} from "./accessKey";
import { resolvePrimaryEnvironmentHttpUrl } from "./target";
import { getMessages, msg } from "gt-react";

const PrimaryEnvironmentRequestOperation = Schema.Literals([
  "fetch-session-state",
  "exchange-bootstrap-credential",
]);
type PrimaryEnvironmentRequestOperation = typeof PrimaryEnvironmentRequestOperation.Type;

export class PrimaryEnvironmentRequestError extends Schema.TaggedError<PrimaryEnvironmentRequestError>()(
  "PrimaryEnvironmentRequestError",
  {
    operation: PrimaryEnvironmentRequestOperation,
    /** 0 when the server did not answer. */
    status: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Primary environment request failed during ${{ operation: this.operation }} (HTTP ${{ status: this.status }}).`,
    ];
  }
}

const isPrimaryEnvironmentRequestError = Schema.is(PrimaryEnvironmentRequestError);

export class PrimaryEnvironmentPairingCredentialRejectedError extends Schema.TaggedError<PrimaryEnvironmentPairingCredentialRejectedError>()(
  "PrimaryEnvironmentPairingCredentialRejectedError",
  {
    providedLength: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Invalid pairing token. Check the token and try again.")];
  }
}

export class PrimaryEnvironmentPairingCredentialRequiredError extends Schema.TaggedError<PrimaryEnvironmentPairingCredentialRequiredError>()(
  "PrimaryEnvironmentPairingCredentialRequiredError",
  {
    providedLength: Schema.Number,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Enter a pairing token to continue.")];
  }
}

type ServerAuthGateState =
  | { status: "authenticated" }
  | {
      status: "requires-auth";
      auth: AuthSessionState["auth"];
      errorMessage?: string;
    };

let bootstrapPromise: Promise<ServerAuthGateState> | null = null;
let resolvedAuthenticatedGateState: ServerAuthGateState | null = null;
let explicitPairingRequested = false;
const authRejectedListeners = new Set<() => void>();

/** Subscribe to revoked/rejected bearer-token events from the primary connection. */
export function onPrimaryAuthRejected(listener: () => void): () => void {
  authRejectedListeners.add(listener);
  return () => void authRejectedListeners.delete(listener);
}

/**
 * Clears cached auth-gate state and any rejected stored key, then notifies the router to re-check sign-in.
 * When `rejectedToken` is provided, skips clearing if a newer key has already been stored in the meantime.
 */
export function handlePrimaryAuthRejected(rejectedToken?: string | null): void {
  const current = readStoredAccessKey();
  if (rejectedToken !== undefined && current !== null && current !== rejectedToken) {
    return;
  }
  resolvedAuthenticatedGateState = null;
  bootstrapPromise = null;
  clearStoredAccessKey();
  for (const listener of authRejectedListeners) listener();
}

export function peekPairingTokenFromUrl(): string | null {
  return getPairingTokenFromUrl(new URL(window.location.href));
}

export function stripPairingTokenFromUrl() {
  const url = new URL(window.location.href);
  const next = stripPairingTokenUrl(url);
  if (next.toString() === url.toString()) {
    return;
  }
  window.history.replaceState(window.history.state, document.title, next.toString());
}

export function takePairingTokenFromUrl(): string | null {
  const token = peekPairingTokenFromUrl();
  if (!token) {
    return null;
  }
  stripPairingTokenFromUrl();
  return token;
}

function getDesktopBootstrapCredential(): string | null {
  // DesktopBackendConfiguration gives primary and WSL the same bootstrap token.
  const bootstraps = window.desktopBridge?.getLocalEnvironmentBootstraps() ?? [];
  const primary = bootstraps.find((entry) => entry.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
  return typeof primary?.bootstrapToken === "string" && primary.bootstrapToken.length > 0
    ? primary.bootstrapToken
    : null;
}

/** Probes `GET /api/auth/session` (utoipa-axum T3 REST route) with optional bearer token. */
function probeAccess(
  operation: PrimaryEnvironmentRequestOperation,
  key: string | null,
): Promise<{ readonly accepted: true } | { readonly accepted: false; readonly cause: unknown }> {
  const url = resolvePrimaryEnvironmentHttpUrl("/api/auth/session");
  return retryTransientBootstrap(async () => {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (key !== null && key.trim().length > 0) {
      headers.Authorization = `Bearer ${key.trim()}`;
    }
    let response: Response;
    try {
      response = await fetch(url, { method: "GET", headers, cache: "no-store" });
    } catch (cause) {
      throw new PrimaryEnvironmentRequestError({ operation, status: 0, cause });
    }
    if (response.status === 401) {
      return { accepted: false, cause: new Error("Unauthorized") } as const;
    }
    if (!response.ok) {
      throw new PrimaryEnvironmentRequestError({
        operation,
        status: response.status,
        cause: new Error(`HTTP ${response.status}`),
      });
    }
    const body = (await response.json()) as { readonly authenticated?: boolean };
    return body.authenticated === false
      ? ({ accepted: false, cause: new Error("Not authenticated") } as const)
      : ({ accepted: true } as const);
  });
}

export async function fetchSessionState(): Promise<AuthSessionState> {
  const { accepted } = await probeAccess("fetch-session-state", await readPrimaryBearerToken());
  return falqSessionState(accepted);
}

/** Falq's access key is the credential itself, so one it accepts is kept as it is. */
async function exchangeBootstrapCredential(credential: string): Promise<void> {
  const probe = await probeAccess("exchange-bootstrap-credential", credential);
  if (!probe.accepted) {
    throw new PrimaryEnvironmentPairingCredentialRejectedError({
      providedLength: credential.length,
      cause: probe.cause,
    });
  }
  storeAccessKey(credential);
}

const TRANSIENT_BOOTSTRAP_STATUS_CODES = new Set([0, 429, 502, 503, 504]);
const BOOTSTRAP_RETRY_TIMEOUT_MS = 15_000;
const BOOTSTRAP_RETRY_STEP_MS = 250;
const BOOTSTRAP_RETRY_MAX_STEP_MS = 1_500;

async function retryTransientBootstrap<T>(operation: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransientBootstrapError(error)) {
        throw error;
      }

      if (Date.now() - startedAt >= BOOTSTRAP_RETRY_TIMEOUT_MS) {
        throw error;
      }

      const baseDelay = Math.min(
        BOOTSTRAP_RETRY_MAX_STEP_MS,
        Math.round(BOOTSTRAP_RETRY_STEP_MS * Math.pow(1.4, attempt)),
      );
      const jitter = Math.floor(Math.random() * 120);
      attempt += 1;
      await waitForBootstrapRetry(baseDelay + jitter);
    }
  }
}

function waitForBootstrapRetry(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

function isTransientBootstrapError(error: unknown): boolean {
  return (
    isPrimaryEnvironmentRequestError(error) && TRANSIENT_BOOTSTRAP_STATUS_CODES.has(error.status)
  );
}

async function bootstrapServerAuth(urlCredential: string | null): Promise<ServerAuthGateState> {
  if (!urlCredential && !getDesktopBootstrapCredential()) {
    const storedKey = readStoredAccessKey();
    if (storedKey !== null && storedKey.length > 0) {
      return { status: "authenticated" };
    }
  }

  const currentSession = await fetchSessionState();
  if (currentSession.authenticated && !urlCredential) {
    return { status: "authenticated" };
  }

  const bootstrapCredential = urlCredential ?? getDesktopBootstrapCredential();
  if (!bootstrapCredential) {
    return {
      status: "requires-auth",
      auth: currentSession.auth,
    };
  }

  try {
    await exchangeBootstrapCredential(bootstrapCredential);
    return { status: "authenticated" };
  } catch (error) {
    const m = await getMessages();
    return {
      status: "requires-auth",
      auth: currentSession.auth,
      errorMessage: thrownErrorMessage(error, m) ?? m(msg("Authentication failed.")),
    };
  }
}

export async function submitServerAuthCredential(credential: string): Promise<void> {
  const trimmedCredential = credential.trim();
  if (!trimmedCredential) {
    throw new PrimaryEnvironmentPairingCredentialRequiredError({
      providedLength: credential.length,
    });
  }

  resolvedAuthenticatedGateState = null;
  await exchangeBootstrapCredential(trimmedCredential);
  resolvedAuthenticatedGateState = { status: "authenticated" };
  bootstrapPromise = null;
  explicitPairingRequested = false;
  stripPairingTokenFromUrl();
}

export async function resolveInitialServerAuthGateState(): Promise<ServerAuthGateState> {
  // Preserve explicit grant replacement across the auth-gate reload triggered by token removal.
  if (window.location.pathname.replace(/\/+$/, "") !== "/pair") {
    explicitPairingRequested = false;
  } else if (peekPairingTokenFromUrl()) {
    explicitPairingRequested = true;
  }
  if (explicitPairingRequested) {
    const currentSession = await fetchSessionState();
    return { status: "requires-auth", auth: currentSession.auth };
  }

  const urlCredential = takePairingTokenFromUrl();
  const previousPromise = bootstrapPromise;
  if (urlCredential) {
    resolvedAuthenticatedGateState = null;
  } else {
    if (previousPromise) {
      return previousPromise;
    }

    if (resolvedAuthenticatedGateState?.status === "authenticated") {
      return resolvedAuthenticatedGateState;
    }
  }

  const nextPromise = previousPromise
    ? previousPromise
        .catch(() => undefined)
        .then(() => {
          resolvedAuthenticatedGateState = null;
          return bootstrapServerAuth(urlCredential);
        })
    : bootstrapServerAuth(urlCredential);
  bootstrapPromise = nextPromise;
  return nextPromise
    .then((result) => {
      if (bootstrapPromise === nextPromise && result.status === "authenticated") {
        resolvedAuthenticatedGateState = result;
      }
      return result;
    })
    .finally(() => {
      if (bootstrapPromise === nextPromise) {
        bootstrapPromise = null;
      }
    });
}

export function __resetServerAuthBootstrapForTests() {
  bootstrapPromise = null;
  resolvedAuthenticatedGateState = null;
  explicitPairingRequested = false;
  authRejectedListeners.clear();
}
