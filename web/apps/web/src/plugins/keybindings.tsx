import {
  KeybindingController,
  type KeybindingControllerOptions,
  PluginRuntimeContext,
  type ScopeCommands,
} from "@falq/client-runtime/plugins";
import { type ReactNode, use, useEffect, useLayoutEffect, useRef } from "react";

import { usePaneThreadId } from "./paneScope";

export { KeybindingController, type KeybindingControllerOptions, type ScopeCommands };

export interface CommandScopeProps {
  readonly scope?: "global";
  readonly focus?: string;
  readonly view?: string;
  readonly keeps?: "control-keys";
  readonly commands?: ScopeCommands;
  readonly children?: ReactNode;
}

const NO_COMMANDS: ScopeCommands = {};

export function CommandScope({
  scope,
  focus,
  view,
  keeps,
  commands = NO_COMMANDS,
  children,
}: CommandScopeProps) {
  const controller = use(PluginRuntimeContext)?.keybindings;
  const threadId = usePaneThreadId();
  const viewOnly =
    view !== undefined &&
    focus === undefined &&
    keeps === undefined &&
    commands === NO_COMMANDS &&
    threadId === null;
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = scope === "global" ? document.documentElement : ref.current;
    if (!controller || !element) return;
    return controller.setScope(element, { focus, keeps, commands, threadId });
  }, [controller, scope, focus, keeps, commands, threadId, viewOnly]);
  useEffect(
    () => (controller && view !== undefined ? controller.addView(view) : undefined),
    [controller, view],
  );
  if (scope === "global" || viewOnly) return children;
  return <div ref={ref} style={{ display: "contents" }}>{children}</div>;
}
