import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export type FillPendingSecret = (value: string) => boolean;

const pendingRequests = new Map<string, Set<FillPendingSecret>>();

export function registerPendingSecretRequest(
  environmentId: EnvironmentId,
  threadId: string,
  fill: FillPendingSecret,
): () => void {
  const key = `${environmentId}\u0000${threadId}`;
  let requests = pendingRequests.get(key);
  if (!requests) {
    requests = new Set();
    pendingRequests.set(key, requests);
  }
  requests.add(fill);
  return () => {
    const current = pendingRequests.get(key);
    if (!current) return;
    current.delete(fill);
    if (current.size === 0) pendingRequests.delete(key);
  };
}

export function fillPendingSecretRequest(
  environmentId: EnvironmentId,
  threadId: string,
  value: string,
): boolean {
  const requests = pendingRequests.get(`${environmentId}\u0000${threadId}`);
  return requests ? [...requests].reverse().some((fill) => fill(value)) : false;
}
