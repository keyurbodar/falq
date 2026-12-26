import {
  createContext,
  lazy,
  Suspense,
  use,
  type ComponentProps,
  type ReactNode,
} from "react";
import type { useThreadFind } from "./useThreadFind";
import type { ThreadFindBar } from "./ThreadFindBar";
import { ChatCanvas } from "./ChatCanvas";
import { useThreadFindOpen } from "./threadFindStore";

const LazyThreadFindActiveProvider = lazy(() =>
  import("./ThreadFindActive").then((mod) => ({ default: mod.ThreadFindActiveProvider })),
);
const LazyThreadFindBarHost = lazy(() =>
  import("./ThreadFindActive").then((mod) => ({ default: mod.ThreadFindBarHost })),
);

type Find = ReturnType<typeof useThreadFind>;
export const ThreadFindTimelineContext = createContext<Find["timelineProps"] | null>(null);
export const ThreadFindBarContext = createContext<Find["barProps"] | null>(null);

export function ThreadFindCanvas({
  findOptions,
  ...canvasProps
}: ComponentProps<typeof ChatCanvas> & {
  findOptions: Parameters<typeof useThreadFind>[0];
}) {
  const isOpen = useThreadFindOpen(findOptions.thread, findOptions.enabled);
  const canvas = <ChatCanvas {...canvasProps} />;
  if (!isOpen) return canvas;
  return (
    <Suspense fallback={canvas}>
      <LazyThreadFindActiveProvider {...findOptions}>{canvas}</LazyThreadFindActiveProvider>
    </Suspense>
  );
}

export function ThreadFind({
  onClose,
  stepRef,
}: Pick<ComponentProps<typeof ThreadFindBar>, "onClose" | "stepRef">) {
  const bar = use(ThreadFindBarContext);
  if (!bar) return null;
  return (
    <Suspense fallback={null}>
      <LazyThreadFindBarHost bar={bar} stepRef={stepRef} onClose={onClose} />
    </Suspense>
  );
}
