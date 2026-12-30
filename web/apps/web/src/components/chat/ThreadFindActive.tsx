import { useEffect, type ComponentProps } from "react";
import { useThreadFind } from "./useThreadFind";
import { ThreadFindBar } from "./ThreadFindBar";
type ThreadFindState = {
  readonly barProps: ReturnType<typeof useThreadFind>["barProps"];
  readonly timelineProps: ReturnType<typeof useThreadFind>["timelineProps"];
};

export function ThreadFindActiveController({
  onChange,
  ...options
}: Parameters<typeof useThreadFind>[0] & {
  readonly onChange: (state: ThreadFindState) => void;
}) {
  const find = useThreadFind(options);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish lazy find controller state to the stable ThreadFindCanvas context without remounting ChatCanvas.
  useEffect(() => {
    onChange({ barProps: find.barProps, timelineProps: find.timelineProps });
  }, [onChange, find.barProps, find.timelineProps]);
  return null;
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
