import {
  buildWidgetDocument,
  parseWidgetMessage,
  WIDGET_SANDBOX,
  type WidgetMessage,
} from "@falq/client-runtime/plugins";
import type { SandboxedHtmlWidgetProps } from "@falq/sdk";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

export { buildWidgetDocument, parseWidgetMessage, WIDGET_SANDBOX, type WidgetMessage };

export function SandboxedHtmlWidget(props: SandboxedHtmlWidgetProps) {
  return <WidgetFrame key={props.html} {...props} />;
}

function WidgetFrame({
  html,
  title,
  state = null,
  onStateChange,
  onAction,
  minHeight = 40,
  maxHeight = 2_000,
  className,
}: SandboxedHtmlWidgetProps) {
  const gt = useGT();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [source] = useState(() => buildWidgetDocument(html, state));
  const [contentHeight, setContentHeight] = useState(minHeight);
  const [loads, setLoads] = useState(0);

  const onMessage = useEffectEvent((event: MessageEvent) => {
    if (event.source === null || event.source !== frameRef.current?.contentWindow) return;
    const message = parseWidgetMessage(event.data);
    if (message?.type === "height") setContentHeight(Math.ceil(message.height));
    else if (message?.type === "state") onStateChange?.(message.state);
    else if (message) onAction?.({ name: message.name, payload: message.payload });
  });

  useEffect(() => {
    const listener = (event: MessageEvent) => onMessage(event);
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, []);

  useEffect(() => {
    if (loads === 1) {
      frameRef.current?.contentWindow?.postMessage({ falqWidget: 1, type: "state", state }, "*");
    }
  }, [state, loads]);

  if (loads > 1) return <p className={className}>{gt`This widget tried to leave its page.`}</p>;
  return (
    <iframe
      ref={frameRef}
      title={title}
      className={className}
      sandbox={WIDGET_SANDBOX}
      srcDoc={source}
      referrerPolicy="no-referrer"
      allow=""
      onLoad={() => setLoads((count) => count + 1)}
      style={{
        display: "block",
        width: "100%",
        border: 0,
        height: Math.min(maxHeight, Math.max(minHeight, contentHeight)),
      }}
    />
  );
}
