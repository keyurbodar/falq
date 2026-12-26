import { expect, it, vi } from "vite-plus/test";

const toastAdd = vi.hoisted(() => vi.fn().mockName("toastManager.add"));

vi.mock("./appInit", () => ({ startAppServices: () => ({ load: async () => {} }) }));
vi.mock("./AppRoot", () => ({ AppRoot: () => null }));
vi.mock("./i18n/runtime", () => ({
  isLocaleReady: () => true,
  whenLocaleReady: async () => {},
}));
vi.mock("./plugins/hostShell", () => ({
  whenInitialExtensionSyncSettled: async () => {},
}));
vi.mock("./components/ui/toast", () => ({
  toastManager: { add: toastAdd },
}));
vi.mock("./lib/falqCompute", () => ({
  scheduleFalqComputeWarmup: () => {},
}));
vi.mock("./lib/falqComputeLoader", () => ({
  registerFalqComputeLoaders: () => {},
}));
vi.mock("react-dom/client", () => ({ default: { createRoot: () => ({ render: () => {} }) } }));

// Boots the entry in a fresh page that shares the tab's sessionStorage, as a reload does.
async function bootThenFailLazyChunk(sessionStorage: Map<string, string>) {
  vi.resetModules();
  toastAdd.mockClear();
  const reload = vi.fn().mockName("location.reload");
  const page = Object.assign(new EventTarget(), {
    sessionStorage: {
      getItem: (key: string) => sessionStorage.get(key) ?? null,
      setItem: (key: string, value: string) => sessionStorage.set(key, value),
      removeItem: (key: string) => sessionStorage.delete(key),
    },
    location: { reload },
  });
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", {
    getElementById: () => ({}),
    addEventListener: () => {},
    removeEventListener: () => {},
    readyState: "loading",
  });
  try {
    const { boot } = await import("./bootstrap");
    await boot;
    const first = new Event("vite:preloadError", { cancelable: true });
    const second = new Event("vite:preloadError", { cancelable: true });
    page.dispatchEvent(first);
    page.dispatchEvent(second);
    return { reload, first, second, toastAdd };
  } finally {
    vi.unstubAllGlobals();
  }
}

it("never silently reloads on post-boot lazy chunk errors and shows a single update toast", async () => {
  const sessionStorage = new Map<string, string>();
  const { reload, first, second } = await bootThenFailLazyChunk(sessionStorage);

  expect(reload).not.toHaveBeenCalled();
  expect(first.defaultPrevented).toBe(true);
  expect(second.defaultPrevented).toBe(true);
  expect(toastAdd).toHaveBeenCalledTimes(1);
});
