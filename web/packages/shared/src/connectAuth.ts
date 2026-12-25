const CONNECT_AUTH_STATE_PARAM = "state";
const CONNECT_AUTH_CHALLENGE_PARAM = "challenge";
const CONNECT_AUTH_PORT_PARAM = "port";

const CONNECT_AUTHORIZE_PATH = "/connect";

/** T3's own hosted app. Links to it are still read; new links name `resolveAppOrigin()` instead. */
export const DEFAULT_HOSTED_APP_URL = "https://app.t3.codes";

/**
 * The origin links to this app should name: `explicit` when given, else the page's own. Empty
 * outside a web page, where links stay relative rather than name a host nobody chose.
 */
export function resolveAppOrigin(explicit?: string): string {
  const chosen = explicit?.trim();
  if (chosen) return chosen;
  const page = (globalThis as { location?: { origin?: string; protocol?: string } }).location;
  return page?.protocol === "http:" || page?.protocol === "https:" ? (page.origin ?? "") : "";
}

/** `path` on `resolveAppOrigin(origin)`, or `path` alone when there is no origin to name. */
export function appUrl(path: string, origin?: string): string {
  const base = resolveAppOrigin(origin);
  return base === "" ? path : new URL(path, base).toString();
}

/** Route through /connect because Clerk's signed-out redirect can lose OAuth query parameters. */
export function buildConnectAuthorizeRequestUrl(input: {
  readonly hostedAppUrl: string;
  readonly state: string;
  readonly challenge: string;
  readonly loopbackPort: number;
}): string {
  const url = new URL(CONNECT_AUTHORIZE_PATH, input.hostedAppUrl);
  url.hash = new URLSearchParams([
    [CONNECT_AUTH_STATE_PARAM, input.state],
    [CONNECT_AUTH_CHALLENGE_PARAM, input.challenge],
    [CONNECT_AUTH_PORT_PARAM, String(input.loopbackPort)],
  ]).toString();
  return url.toString();
}
