/**
 * Falq serves the app, its HTTP API and its sockets from one origin, so requests are relative by
 * default and only a configured base makes them absolute.
 */
export type FalqQuery = Readonly<Record<string, string | number | undefined>>;

function withQuery(path: string, query: FalqQuery | undefined): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value !== undefined) params.set(name, String(value));
  }
  const search = params.toString();
  return search === "" ? path : `${path}?${search}`;
}

export function falqHttpUrl(
  httpBaseUrl: string | undefined,
  path: string,
  query?: FalqQuery,
): string {
  const relative = withQuery(path, query);
  return httpBaseUrl === undefined ? relative : new URL(relative, httpBaseUrl).toString();
}

/** `ws:` for an `http:` base and `wss:` for an `https:` one, on the same host and port. */
export function falqSocketUrl(baseUrl: string, path: string, query?: FalqQuery): string {
  const url = new URL(withQuery(path, query), baseUrl);
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  return url.toString();
}

export const FALQ_SOCKET_PROTOCOL = "falq.v1";

/** Browsers cannot set headers on a socket, so Falq reads the token from an offered subprotocol. */
export function falqSocketProtocols(token: string | null | undefined): ReadonlyArray<string> {
  return token ? [FALQ_SOCKET_PROTOCOL, `falq.bearer.${token}`] : [FALQ_SOCKET_PROTOCOL];
}
