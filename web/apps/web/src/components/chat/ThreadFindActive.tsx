import { type ComponentProps, type ReactNode } from "react";
import { useThreadFind } from "./useThreadFind";
import { ThreadFindBar } from "./ThreadFindBar";
import { ThreadFindBarContext, ThreadFindTimelineContext } from "./ThreadFindProvider";

export function ThreadFindActiveProvider({
  children,
  ...options
}: Parameters<typeof useThreadFind>[0] & { children: ReactNode }) {
  const find = useThreadFind(options);
  return (
    <ThreadFindBarContext value={find.barProps}>
      <ThreadFindTimelineContext value={find.timelineProps}>{children}</ThreadFindTimelineContext>
    </ThreadFindBarContext>
  );
}

export function ThreadFindBarHost({
  bar,
  onClose,
  stepRef,
}: {
  readonly bar: NonNullable<ReturnType<typeof useThreadFind>["barProps"]>;
  readonly onClose: () => void;
  readonly stepRef: ComponentProps<typeof ThreadFindBar>["stepRef"];
}) {
  return (
    <ThreadFindBar
      {...bar}
      stepRef={stepRef}
      onClose={() => {
        bar.onClose();
        onClose();
      }}
    />
  );
}
