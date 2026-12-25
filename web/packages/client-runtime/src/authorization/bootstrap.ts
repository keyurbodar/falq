import * as Effect from "effect/Effect";

import { mapRemoteEnvironmentError } from "../connection/errors.ts";
import { loadRemoteRuntime, type RemoteRuntime } from "../connection/loadRemoteRuntime.ts";

/** Trades a one-time credential for a bearer session, with the remote code loaded for it. */
export const bootstrapRemoteBearerSession = (
  input: Parameters<RemoteRuntime["RemoteRequests"]["bootstrapRemoteBearerSession"]>[0],
) =>
  Effect.flatMap(loadRemoteRuntime, ({ RemoteRequests }) =>
    RemoteRequests.bootstrapRemoteBearerSession(input).pipe(
      Effect.mapError((error) => mapRemoteEnvironmentError(error)),
    ),
  );
