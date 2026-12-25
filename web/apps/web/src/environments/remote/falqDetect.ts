import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { falqDescriptor, makeFalqClient } from "@t3tools/client-runtime/falq";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";

export const FALQ_BLOOD_ENGINE = "falq-blood";

export interface DetectedRemoteFalqEndpoint {
  readonly transport: "falq";
  readonly descriptor: ExecutionEnvironmentDescriptor;
}

/**
 * Probes `${httpBaseUrl}/api/v1/health` and returns `{ transport: "falq", descriptor }`
 * when the remote endpoint identifies itself as `engine: "falq-blood"`.
 */
export async function probeRemoteFalqEndpoint(
  httpBaseUrl: string,
  options?: { readonly fetch?: typeof globalThis.fetch },
): Promise<DetectedRemoteFalqEndpoint | null> {
  try {
    const client = makeFalqClient({
      httpBaseUrl,
      ...(options?.fetch === undefined ? {} : { fetch: options.fetch }),
    });
    const health = await Effect.runPromise(client.health);
    if (health.engine !== FALQ_BLOOD_ENGINE) {
      return null;
    }
    return {
      transport: "falq",
      descriptor: falqDescriptor(httpBaseUrl, health),
    };
  } catch {
    return null;
  }
}

/**
 * Prepares a remote connection as `transport: "falq"` when the target endpoint
 * answers `/api/v1/health` with `engine: "falq-blood"`.
 */
export async function prepareRemoteFalqConnection(input: {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly label?: string;
  readonly token?: string | null;
  readonly fetch?: typeof globalThis.fetch;
}): Promise<Pick<PreparedConnection, "transport" | "environmentId" | "label" | "httpBaseUrl" | "socketUrl" | "httpAuthorization" | "descriptor"> | null> {
  const detected = await probeRemoteFalqEndpoint(input.httpBaseUrl, {
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
  });
  if (detected === null) return null;
  const socketUrl = new URL("/ws", input.wsBaseUrl.endsWith("/") ? input.wsBaseUrl : `${input.wsBaseUrl}/`).toString();
  return {
    transport: "falq",
    environmentId: detected.descriptor.environmentId,
    label: input.label?.trim() || detected.descriptor.label,
    httpBaseUrl: input.httpBaseUrl,
    socketUrl,
    httpAuthorization: input.token ? { _tag: "Bearer", token: input.token } : null,
    descriptor: detected.descriptor,
  };
}
