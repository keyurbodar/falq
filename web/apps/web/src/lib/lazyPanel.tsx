import { type FunctionComponent, type ReactNode, Suspense, useLayoutEffect, useState } from "react";
import { preloadChunk, trackRequiredChunkLoad } from "./chunkReloadGuard";

// Suspense can keep its fallback for 300 ms after an import resolves. Mount panels from
// state instead. The browser deduplicates imports, and a failed preload stays retryable.
export function lazyPanel<Props extends object>(
  load: () => Promise<{ default: FunctionComponent<Props> }>,
  fallback: ReactNode = null,
) {
  type Module = Awaited<ReturnType<typeof load>>;
  let loaded: Module | undefined;

  async function read() {
    if (loaded) return loaded;
    const mod = await load();
    if (!mod || typeof mod.default !== "function") {
      throw new TypeError("Failed to fetch dynamically imported module: panel chunk unavailable");
    }
    loaded = mod;
    return mod;
  }

  function usePanel() {
    const [result, setResult] = useState<Module | { error: unknown } | undefined>(() => loaded);
    // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- start the required import before the browser paints the panel
    useLayoutEffect(() => {
      if (!result) {
        void trackRequiredChunkLoad(read).then(setResult, (error: unknown) => setResult({ error }));
      }
    }, [result]);
    if (result && "error" in result) throw result.error;
    return result?.default;
  }

  function Panel(props: Props) {
    const Component = usePanel();
    return Component ? <Component {...props} /> : fallback;
  }

  function Ready({ children }: { children: ReactNode }) {
    return usePanel() ? <Suspense fallback={null}>{children}</Suspense> : null;
  }

  return Object.assign(Panel, { preload: () => preloadChunk(read), Ready });
}
