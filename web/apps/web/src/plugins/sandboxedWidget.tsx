import { isJsonValue, type JsonValue, type SandboxedHtmlWidgetProps } from "@falq/sdk";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

/** Never `allow-same-origin`: without it the frame's origin is opaque and shares nothing with Falq. */
export const WIDGET_SANDBOX = "allow-scripts allow-modals";

const DEFAULT_MIN_HEIGHT = 40;
const DEFAULT_MAX_HEIGHT = 2_000;

// No network: a widget has only what it was given, and cannot send that anywhere.
const WIDGET_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data:",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/** What the widget sends. Everything in it is untrusted. */
export type WidgetMessage =
  | { readonly type: "height"; readonly height: number }
  | { readonly type: "state"; readonly state: JsonValue }
  | { readonly type: "action"; readonly name: string; readonly payload: JsonValue };

/** Runs in the frame, before the widget's own markup. Written as text: it shares no code with us. */
const widgetRuntime = (state: string) => `
(() => {
  const send = (message) => parent.postMessage({ falqWidget: 1, ...message }, "*");
  const listeners = new Set();
  let state = ${state};
  window.falq = Object.freeze({
    get state() { return state; },
    setState(next) { state = next; send({ type: "state", state: next }); },
    onState(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    action(name, payload = null) { send({ type: "action", name: String(name), payload }); },
  });
  addEventListener("message", (event) => {
    if (event.source !== parent || event.data?.falqWidget !== 1 || event.data.type !== "state") return;
    state = event.data.state;
    for (const listener of listeners) listener(state);
  });
  const measure = () => send({ type: "height", height: document.documentElement.getBoundingClientRect().height });
  new ResizeObserver(measure).observe(document.documentElement);
  addEventListener("load", measure);
})();`;

export function buildWidgetDocument(html: string, state: JsonValue): string {
  // `</script>` in a string would end the script; the line separators are not valid in old parsers.
  const json = JSON.stringify(state)
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${WIDGET_CSP}"><style>html{height:auto}body{margin:0}</style><script>${widgetRuntime(json)}</script></head><body>${html}</body></html>`;
}

/** The message in `data`, or null when it is not one a widget may send. */
export function parseWidgetMessage(data: unknown): WidgetMessage | null {
  if (typeof data !== "object" || data === null || !("falqWidget" in data) || !("type" in data)) {
    return null;
  }
  const { falqWidget, type, height, state, name, payload } = data as Record<string, unknown>;
  if (falqWidget !== 1) return null;
  if (type === "height") {
    return typeof height === "number" && Number.isFinite(height) && height >= 0
      ? { type, height }
      : null;
  }
  if (type === "state") return isJsonValue(state) ? { type, state } : null;
  if (type === "action") {
    return typeof name === "string" && name.length <= 200 && isJsonValue(payload)
      ? { type, name, payload }
      : null;
  }
  return null;
}

/** Draws untrusted HTML, as an agent writes it, where it can reach nothing of Falq's. */
export function SandboxedHtmlWidget(props: SandboxedHtmlWidgetProps) {
  // Other markup is another widget: it starts afresh.
  return <WidgetFrame key={props.html} {...props} />;
}

function WidgetFrame({
  html,
  title,
  state = null,
  onStateChange,
  onAction,
  minHeight = DEFAULT_MIN_HEIGHT,
  maxHeight = DEFAULT_MAX_HEIGHT,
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
    // An opaque origin cannot be named, so the target is `*`. Only this frame gets the message.
    if (loads === 1) {
      frameRef.current?.contentWindow?.postMessage({ falqWidget: 1, type: "state", state }, "*");
    }
  }, [state, loads]);

  // Loading twice means it went to another page, which could carry data off in its address.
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
