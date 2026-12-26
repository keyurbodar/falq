/** The Falq servers this page is connected to, for code that has only an environment's id. */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as Effect from "effect/Effect";

import type { FalqClient } from "./client.ts";
import type { FalqStore } from "./store.ts";

export interface FalqEnvironment {
  readonly store: FalqStore;
  /** Active HTTP client for this environment, or null while disconnected. */
  client?: FalqClient | null;
  /**
   * Loads a thread's history into `store` and follows it. False when Falq does not have the thread.
   * Null while there is no connection.
   */
  openThread: ((threadId: string) => Effect.Effect<boolean, Error>) | null;
  /** Loads older turns before the current tail window on demand. */
  loadEarlier?: ((threadId: string) => Effect.Effect<boolean>) | null;
}

export const falqEnvironments = new Map<EnvironmentId, FalqEnvironment>();

/** What this page knows of a Falq server. Undefined for an environment that is none. */
export const falqStoreOf = (environmentId: EnvironmentId): FalqStore | undefined =>
  falqEnvironments.get(environmentId)?.store;

/** The active `FalqClient` for `environmentId`, or undefined when disconnected or not a Falq environment. */
export const getFalqClientForEnvironment = (
  environmentId: EnvironmentId,
): FalqClient | undefined => falqEnvironments.get(environmentId)?.client ?? undefined;
