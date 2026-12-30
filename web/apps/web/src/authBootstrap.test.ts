import type { DesktopBridge } from "@falq/contracts/ipc";
import { FALQ_AUTH } from "@falq/client-runtime/falq";
import { createBrowserHistory } from "@tanstack/react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetServerAuthBootstrapForTests,
  resolveInitialServerAuthGateState,
  submitServerAuthCredential,
  takePairingTokenFromUrl,
} from "./environments/primary";
import { handlePrimaryAuthRejected, onPrimaryAuthRejected } from "./environments/primary/auth";
import { readPrimaryBearerToken, storeAccessKey } from "./environments/primary/accessKey";

type TestWindow = {
  location: URL;
  history: {
    state: unknown;
    replaceState: (_data: unknown, _unused: string, url?: string) => void;
  };
  localStorage: Storage;
  addEventListener: () => void;
  dispatchEvent: () => boolean;
  desktopBridge?: DesktopBridge;
};

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    get length() {
      return items.size;
    },
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, value),
  };
}

function installTestBrowser(url: string) {
  const testWindow: TestWindow = {
    location: new URL(url),
    history: {
      state: null,
      replaceState: (data, _unused, nextUrl) => {
        testWindow.history.state = data;
        if (nextUrl !== undefined) {
          testWindow.location = new URL(nextUrl, testWindow.location.href);
        }
      },
    },
    localStorage: memoryStorage(),
    addEventListener: () => {},
    dispatchEvent: () => true,
  };
  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("document", { title: "Falq" });
  return testWindow;
}

/** A Falq server that wants `accessKey`; the keys its requests carried are recorded. */
function installFalq(accessKey: string, options?: { readonly before?: () => Promise<void> }) {
  const requests: Array<{ readonly url: string; readonly key: string | null }> = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const authorization = new Headers(init.headers).get("authorization");
    requests.push({ url: input, key: authorization?.replace("Bearer ", "") ?? null });
    await options?.before?.();
    return authorization === `Bearer ${accessKey}` || accessKey === ""
      ? Response.json({ turns: [] })
      : Response.json({ code: "unauthorized", message: "bad token" }, { status: 401 });
  });
  return requests;
}

const REQUIRES_AUTH = { status: "requires-auth", auth: FALQ_AUTH };
const REJECTED = "Invalid pairing token. Check the token and try again.";

describe("resolveInitialServerAuthGateState", () => {
  beforeEach(() => {
    installTestBrowser("http://localhost/");
  });

  afterEach(() => {
    __resetServerAuthBootstrapForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("opens a server without an access key after one same-origin request", async () => {
    const requests = installFalq("");

    await expect(
      Promise.all([resolveInitialServerAuthGateState(), resolveInitialServerAuthGateState()]),
    ).resolves.toEqual([{ status: "authenticated" }, { status: "authenticated" }]);
    await resolveInitialServerAuthGateState();

    expect(requests).toEqual([{ url: "http://localhost/api/v1/turns/pending", key: null }]);
  });

  it("asks for the key of a server that wants one", async () => {
    installFalq("secret");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual(REQUIRES_AUTH);
  });

  it("keeps a key from the URL for later loads and removes it from the address", async () => {
    const requests = installFalq("secret");
    const testWindow = installTestBrowser("http://localhost/#token=secret");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({ status: "authenticated" });
    expect(testWindow.location.href).toBe("http://localhost/");
    await expect(readPrimaryBearerToken()).resolves.toBe("secret");

    __resetServerAuthBootstrapForTests();
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({ status: "authenticated" });
    expect(requests.at(-1)?.key).toBe("secret");
  });

  it("reports a rejected URL key without storing it", async () => {
    installFalq("secret");
    installTestBrowser("http://localhost/#token=wrong");

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
      ...REQUIRES_AUTH,
      errorMessage: REJECTED,
    });
    await expect(readPrimaryBearerToken()).resolves.toBeNull();
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual(REQUIRES_AUTH);
  });

  it("waits for a server that is still starting", async () => {
    let unreachable = 1;
    installFalq("", {
      before: async () => {
        if (unreachable-- > 0) throw new TypeError("Failed to fetch");
      },
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    await Promise.all([
      expect(resolveInitialServerAuthGateState()).resolves.toEqual({ status: "authenticated" }),
      vi.advanceTimersByTimeAsync(1_000),
    ]);
  });

  it("uses the credential the desktop app provides", async () => {
    const requests = installFalq("desktop-token");
    const testWindow = installTestBrowser("http://localhost/");
    testWindow.desktopBridge = {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [
        {
          id: "primary",
          label: "Local",
          httpBaseUrl: "http://localhost:4243",
          wsBaseUrl: "ws://localhost:4243",
          bootstrapToken: "desktop-token",
        },
      ],
      getLocalEnvironmentBearerToken: async () => null,
    } as unknown as DesktopBridge;

    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({ status: "authenticated" });
    expect(requests.map(({ key }) => key)).toEqual([null, "desktop-token"]);
  });

  it("takes a pairing token from the location hash and strips it immediately", () => {
    const testWindow = installTestBrowser("http://localhost/#token=pairing-token");

    expect(takePairingTokenFromUrl()).toBe("pairing-token");
    expect(testWindow.location.hash).toBe("");
  });

  it.each([{ cached: false }, { cached: true }])(
    "replaces the key on /pair when cached=$cached",
    async ({ cached }) => {
      installFalq("");
      const testWindow = installTestBrowser("http://localhost/");
      if (cached) await resolveInitialServerAuthGateState();

      installFalq("replacement");
      testWindow.location = new URL("http://localhost/pair#token=replacement");
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual(REQUIRES_AUTH);

      await submitServerAuthCredential(takePairingTokenFromUrl()!);
      await expect(readPrimaryBearerToken()).resolves.toBe("replacement");
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual({
        status: "authenticated",
      });
    },
  );

  it("keeps pairing open while a replacement key is checked and after it is rejected", async () => {
    installFalq("secret");
    const testWindow = installTestBrowser("http://localhost/pair#token=wrong");
    const history = createBrowserHistory({
      window: {
        get location() {
          return testWindow.location;
        },
        history: testWindow.history,
        addEventListener() {},
        removeEventListener() {},
      },
    });
    const gateLoads: Array<ReturnType<typeof resolveInitialServerAuthGateState>> = [];
    const unsubscribe = history.subscribe(() => {
      gateLoads.push(resolveInitialServerAuthGateState());
    });
    try {
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual(REQUIRES_AUTH);

      // Token removal synchronously reloads the TanStack auth gate via replaceState.
      const token = takePairingTokenFromUrl();
      expect(gateLoads).toHaveLength(1);
      await expect(gateLoads[0]).resolves.toEqual(REQUIRES_AUTH);

      const rejected = expect(submitServerAuthCredential(token!)).rejects.toMatchObject({
        _tag: "PrimaryEnvironmentPairingCredentialRejectedError",
        message: REJECTED,
      });
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual(REQUIRES_AUTH);
      await rejected;
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual(REQUIRES_AUTH);
    } finally {
      unsubscribe();
      history.destroy();
    }
  });

  it("clears a revoked stored key and gate cache when auth is rejected", async () => {
    installFalq("new-secret");
    storeAccessKey("revoked-secret");
    await expect(resolveInitialServerAuthGateState()).resolves.toEqual({ status: "authenticated" });

    let notified = 0;
    const stop = onPrimaryAuthRejected(() => {
      notified += 1;
    });
    try {
      // A stale rejection for an older token must NOT erase a newer saved key.
      handlePrimaryAuthRejected("older-token");
      expect(notified).toBe(0);
      await expect(readPrimaryBearerToken()).resolves.toBe("revoked-secret");

      handlePrimaryAuthRejected("revoked-secret");
      expect(notified).toBe(1);
      await expect(readPrimaryBearerToken()).resolves.toBeNull();
      await expect(resolveInitialServerAuthGateState()).resolves.toEqual(REQUIRES_AUTH);
    } finally {
      stop();
    }
  });
});
