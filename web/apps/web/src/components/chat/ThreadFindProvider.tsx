import {
  createContext,
  lazy,
  Suspense,
  use,
  useEffect,
  useState,
  type ComponentProps,
} from "react";
import type { useThreadFind } from "./useThreadFind";
import type { ThreadFindBar } from "./ThreadFindBar";
import { ChatCanvas } from "./ChatCanvas";
import { useThreadFindOpen } from "./threadFindStore";

const LazyThreadFindActiveController = lazy(() =>
  import("./ThreadFindActive").then((mod) => ({ default: mod.ThreadFindActiveController })),
);
const LazyThreadFindBarHost = lazy(() =>
  import("./ThreadFindActive").then((mod) => ({ default: mod.ThreadFindBarHost })),
);

type Find = ReturnType<typeof useThreadFind>;
export interface ThreadFindState {
  readonly barProps: Find["barProps"] | null;
  readonly timelineProps: Find["timelineProps"] | null;
}

const EMPTY_FIND_STATE: ThreadFindState = { barProps: null, timelineProps: null };

export const ThreadFindTimelineContext = createContext<Find["timelineProps"] | null>(null);
export const ThreadFindBarContext = createContext<Find["barProps"] | null>(null);

export function ThreadFindCanvas({
  findOptions,
  ...canvasProps
}: ComponentProps<typeof ChatCanvas> & {
  findOptions: Parameters<typeof useThreadFind>[0];
}) {
  const isOpen = useThreadFindOpen(findOptions.thread, findOptions.enabled);
  const [findState, setFindState] = useState<ThreadFindState>(EMPTY_FIND_STATE);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clear published find state when Find closes without unmounting ChatCanvas.
  useEffect(() => {
    if (!isOpen) setFindState(EMPTY_FIND_STATE);
  }, [isOpen]);

  // Keep <ChatCanvas> at a single stable tree position across Find open/hydrate/close so
  // MessagesTimeline, ChatComposer, scroll position, and resize observers never remount.
  return (
    <ThreadFindBarContext value={isOpen ? findState.barProps : null}>
      <ThreadFindTimelineContext value={isOpen ? findState.timelineProps : null}>
        <ChatCanvas {...canvasProps} />
        {isOpen ? (
          <Suspense fallback={null}>
            <LazyThreadFindActiveController {...findOptions} onChange={setFindState} />
          </Suspense>
        ) : null}
      </ThreadFindTimelineContext>
    </ThreadFindBarContext>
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
