import { DEFAULT_HOSTED_APP_URL, resolveAppOrigin } from "./connectAuth.ts";
import { isLoopbackHost } from "./preview.ts";
import { parseUrl } from "./url.ts";

/**
 * `value` without its secrets when a sign-in may return there: the desktop app, this machine, T3's
 * hosted app, or the app at `appOrigin`, by default the one this page is.
 */
export function providerAuthReturnUrl(
  value: string | undefined,
  appOrigin?: string,
): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const desktop = ["t3code:", "t3code-dev:"].includes(url.protocol) && url.host === "app";
    const web =
      ["http:", "https:"].includes(url.protocol) &&
      (isLoopbackHost(url.hostname) ||
        [DEFAULT_HOSTED_APP_URL, parseUrl(resolveAppOrigin(appOrigin))?.origin].includes(
          url.origin,
        ));
    if (
      url.username ||
      url.password ||
      (!desktop && !web) ||
      (url.pathname !== "/welcome" &&
        url.pathname !== "/settings" &&
        !url.pathname.startsWith("/settings/"))
    )
      return undefined;
    for (const key of Array.from(url.searchParams.keys())) {
      if (
        url.pathname === "/welcome" ||
        !["machine", "project", "checkout", "environmentId", "instanceId"].includes(key)
      ) {
        url.searchParams.delete(key);
      }
    }
    if (url.pathname !== "/welcome" || !/^#agents:[\w-]+$/u.test(url.hash)) url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}
