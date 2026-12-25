import type { SealedSurface } from "@falq/sdk";
import { useGT } from "gt-react";
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { useOwnerWindow } from "~/lib/ownerWindow";

// Approvals, secrets and trust prompts. Extensions run in this page, so what keeps them out is
// distance: no token or slot leads here; a closed shadow root in the top layer keeps out page CSS,
// themes and selectors; the page behind is inert; and typing never reaches page-wide listeners.
// The browser functions used are taken now, before any extension has loaded and could swap them.
const canUseDom = typeof document !== "undefined";
const native = canUseDom
  ? {
      attachShadow: Element.prototype.attachShadow,
      showModal: HTMLDialogElement.prototype.showModal,
      close: HTMLDialogElement.prototype.close,
      showPopover: HTMLElement.prototype.showPopover,
      readValue: Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.get,
    }
  : null;

/** Inline and important: no stylesheet outranks it, in whatever layer. */
const HOST_STYLE = [
  "display: contents",
  "visibility: visible",
  "pointer-events: auto",
  "user-select: auto",
]
  .map((declaration) => `${declaration} !important;`)
  .join(" ");

/** A hidden root hides the top layer with it, so these hold on `<html>` while a prompt is open. */
const ROOT_STYLE = [
  ["display", "block"],
  ["content-visibility", "visible"],
] as const;

/** How often the dialog climbs back over something else that enters the top layer. */
const MAX_RAISES = 50;

const PRIVATE_EVENTS = [
  "keydown",
  "keypress",
  "keyup",
  "beforeinput",
  "input",
  "compositionstart",
  "compositionupdate",
  "compositionend",
  "paste",
  "copy",
  "cut",
] as const;

const SEALED_CSS = `
.sealed {
  all: initial;
  --surface: #ffffff; --text: #18181b; --muted: #52525b; --line: #d4d4d8; --field: #f4f4f5;
  --accent: #1d4ed8; --on-accent: #ffffff; --danger: #b91c1c; --warning: #fef3c7; --on-warning: #451a03;
  color-scheme: light;
  display: block; color: var(--text); background: var(--surface);
  font: 14px/1.5 ui-sans-serif, system-ui, sans-serif;
}
.sealed[data-dark] {
  --surface: #18181b; --text: #fafafa; --muted: #a1a1aa; --line: #3f3f46; --field: #27272a;
  --accent: #3b82f6; --on-accent: #ffffff; --danger: #dc2626; --warning: #451a03; --on-warning: #fef3c7;
  color-scheme: dark;
}
dialog { all: revert; padding: 0; border: 0; background: none; color: inherit; overflow: visible; outline: none; }
dialog::backdrop { background: rgb(0 0 0 / 0.5); }
dialog[popover] { inset: auto 0 0 0; margin: 0; width: 100%; max-width: none; }
dialog[popover]::backdrop { background: none; }
.panel {
  box-sizing: border-box; width: min(32rem, calc(100vw - 2rem)); max-height: calc(100dvh - 2rem);
  overflow: auto; padding: 20px; border: 1px solid var(--line); border-radius: 12px;
  box-shadow: 0 16px 48px rgb(0 0 0 / 0.3);
}
h2 { margin: 0; font-size: 16px; font-weight: 600; }
p { margin: 8px 0 0; color: var(--muted); white-space: pre-line; overflow-wrap: anywhere; }
p.error { color: var(--danger); }
a { color: var(--accent); }
ul { margin: 12px 0 0; padding-left: 20px; }
pre {
  margin: 12px 0 0; padding: 10px 12px; max-height: 16rem; overflow: auto; border-radius: 8px;
  background: var(--field); font: 12px/1.5 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere;
}
label { display: block; margin-top: 12px; font-weight: 500; }
input {
  box-sizing: border-box; display: block; width: 100%; margin-top: 4px; padding: 8px 10px;
  border: 1px solid var(--line); border-radius: 8px; background: var(--field); color: var(--text); font: inherit;
}
.actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 20px; }
button {
  min-height: 32px; padding: 4px 12px; border: 1px solid var(--line); border-radius: 8px;
  background: var(--surface); color: var(--text); font: inherit; font-weight: 500; cursor: pointer;
}
button[data-tone="primary"] { border-color: var(--accent); background: var(--accent); color: var(--on-accent); }
button[data-tone="danger"] { border-color: var(--danger); background: var(--danger); color: #ffffff; }
:is(button, input):focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.bar {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 12px;
  padding: 8px 16px; background: var(--warning); color: var(--on-warning);
}
@media (pointer: coarse) { button { min-height: 44px; } }
`;

/** Every host made here. An attribute would let the page pass its own elements off as one. */
const sealedHosts = new WeakSet<Element>();
const openDialogs = new Set<Element>();

/** Whether an approval, secret or trust prompt is waiting for the user. */
export const isSealedDialogOpen = (): boolean => openDialogs.size > 0;

const privateWindows = new WeakSet<Window>();

/**
 * The browser still types into the field, submits on Enter and closes on Escape: those do not need
 * the event to travel.
 */
function keepKeysPrivate(view: Window): void {
  if (privateWindows.has(view)) return;
  privateWindows.add(view);
  for (const type of PRIVATE_EVENTS) {
    view.addEventListener(
      type,
      (event) => {
        if (openDialogs.has(event.target as Element)) event.stopImmediatePropagation();
      },
      { capture: true },
    );
  }
}

if (canUseDom) {
  // First in line, since this module loads before any extension.
  keepKeysPrivate(window);
}

/** `instanceof HTMLElement`, also for elements of a thread pop-out's window. */
const isHtmlElement = (element: Element): element is HTMLElement => "inert" in element;

interface SealedLayer {
  readonly mount: HTMLElement;
  readonly open: (onDismiss: () => void) => () => void;
}

function createSealedLayer(surface: SealedSurface, modal: boolean, view: Window): SealedLayer {
  if (!native) throw new Error("Sealed surfaces need a browser.");
  keepKeysPrivate(view);
  const doc = view.document;
  const rootStyle = doc.documentElement.style;
  const host = doc.createElement("div");
  host.dataset.falqSealed = surface;
  sealedHosts.add(host);
  const root = native.attachShadow.call(host, { mode: "closed" });
  const style = doc.createElement("style");
  style.textContent = SEALED_CSS;
  const dialog = doc.createElement("dialog");
  dialog.tabIndex = -1;
  if (modal) dialog.setAttribute("aria-labelledby", "title");
  else dialog.popover = "manual";
  const mount = doc.createElement("div");
  mount.className = "sealed";
  dialog.append(mount);
  root.append(style, dialog);

  const show = () => {
    if (!host.isConnected) doc.documentElement.append(host);
    if (modal) {
      if (dialog.open) return;
      native.showModal.call(dialog);
      // The browser picks the first button. A key meant for the page must not press that.
      (mount.querySelector("input") ?? dialog).focus();
    } else if (!dialog.matches(":popover-open")) native.showPopover.call(dialog);
  };

  const open = (onDismiss: () => void) => {
    mount.toggleAttribute("data-dark", doc.documentElement.classList.contains("dark"));
    let closing = false;
    const inerted = new Set<HTMLElement>();
    let raises = 0;
    const styledRoot = ROOT_STYLE.map(
      ([name]) =>
        [name, rootStyle.getPropertyValue(name), rootStyle.getPropertyPriority(name)] as const,
    );
    const showRoot = () => {
      for (const [name, value] of ROOT_STYLE) {
        if (rootStyle.getPropertyValue(name) === value && rootStyle.getPropertyPriority(name)) {
          continue;
        }
        rootStyle.setProperty(name, value, "important");
      }
    };
    // Undoes whatever the page does to get in front of, or rid of, the dialog.
    const guard = () => {
      if (closing) return;
      if (host.getAttribute("style") !== HOST_STYLE) host.setAttribute("style", HOST_STYLE);
      if (host.inert) host.inert = false;
      if (!host.isConnected && dialog.open) native.close.call(dialog);
      if (modal) showRoot();
      show();
      if (!modal) return;
      for (const element of doc.documentElement.children) {
        if (element === doc.head || !isHtmlElement(element)) continue;
        if (sealedHosts.has(element) || element.inert) continue;
        element.inert = true;
        inerted.add(element);
        observer.observe(element, { attributeFilter: ["inert"] });
      }
    };
    const observer = new MutationObserver(guard);
    const raise = (event: Event) => {
      if (closing || event.target === host || raises >= MAX_RAISES) return;
      if (event.type === "toggle" && (event as ToggleEvent).newState !== "open") return;
      raises++;
      const focused = root.activeElement;
      reopening = true;
      native.close.call(dialog);
      native.showModal.call(dialog);
      if (focused && isHtmlElement(focused)) focused.focus();
    };
    let reopening = false;
    const onCancel = (event: Event) => {
      event.preventDefault();
      onDismiss();
    };
    // A second Escape closes a dialog even when its first was refused.
    const onClose = () => {
      if (reopening) reopening = false;
      else if (!closing && !dialog.open) onDismiss();
    };

    if (modal) {
      openDialogs.add(host);
      dialog.addEventListener("cancel", onCancel);
      dialog.addEventListener("close", onClose);
      doc.addEventListener("toggle", raise, { capture: true });
      doc.addEventListener("fullscreenchange", raise, { capture: true });
    }
    host.setAttribute("style", HOST_STYLE);
    guard();
    observer.observe(doc.documentElement, {
      childList: true,
      ...(modal ? { attributeFilter: ["style"] } : {}),
    });
    observer.observe(host, { attributes: true });

    return () => {
      closing = true;
      observer.disconnect();
      openDialogs.delete(host);
      dialog.removeEventListener("cancel", onCancel);
      dialog.removeEventListener("close", onClose);
      doc.removeEventListener("toggle", raise, { capture: true });
      doc.removeEventListener("fullscreenchange", raise, { capture: true });
      // First, so closing can give the focus back to where it was.
      for (const element of inerted) element.inert = false;
      if (dialog.open) native.close.call(dialog);
      host.remove();
      if (!modal) return;
      for (const [name, value, priority] of styledRoot) {
        rootStyle.setProperty(name, value, priority);
      }
    };
  };
  return { mount, open };
}

function SealedLayerPortal({
  surface,
  modal,
  onDismiss,
  children,
}: {
  readonly surface: SealedSurface;
  readonly modal: boolean;
  readonly onDismiss: () => void;
  readonly children?: ReactNode;
}) {
  const view = useOwnerWindow();
  const [layer] = useState(() => createSealedLayer(surface, modal, view));
  const dismiss = useRef(onDismiss);
  useEffect(() => {
    dismiss.current = onDismiss;
  }, [onDismiss]);
  useLayoutEffect(() => layer.open(() => dismiss.current()), [layer]);
  return createPortal(children, layer.mount);
}

export interface SealedAction {
  readonly id: string;
  readonly label: string;
  readonly tone?: "primary" | "danger";
}

export interface SealedSecretField {
  readonly name: string;
  readonly label: string;
  readonly placeholder?: string;
  readonly optional?: boolean;
  /** False shows what is typed, for a user name beside a password. */
  readonly secret?: boolean;
}

/** All text, never markup or elements, so nothing an extension made can be drawn in here. */
export interface SealedRequest {
  readonly id: string;
  readonly surface: Exclude<SealedSurface, "security.safe_bar">;
  readonly title: string;
  readonly description?: string;
  /** What is being decided on, word for word: a command, a path, a diff. */
  readonly detail?: string;
  readonly items?: readonly string[];
  /** A page to open, by its whole address. */
  readonly link?: string;
  /** What went wrong with the last answer. */
  readonly error?: string;
  readonly fields?: readonly SealedSecretField[];
  /** In reading order. Enter in a field picks the last. */
  readonly actions: readonly SealedAction[];
  /** The action Escape stands for. It must be the safe one. */
  readonly dismissAction: string;
}

export interface SealedDecision {
  readonly requestId: string;
  readonly action: string;
  /** What was typed, by field name. Empty when the request was dismissed. */
  readonly values: Readonly<Record<string, string>>;
}

export interface SealedSecurityDialogProps {
  readonly request: SealedRequest | null;
  readonly onDecide: (decision: SealedDecision) => void;
}

/** Asks the user to decide something only the user may decide. */
export function SealedSecurityDialog({ request, onDecide }: SealedSecurityDialogProps) {
  if (!request) return null;
  const dismiss = () =>
    onDecide({ requestId: request.id, action: request.dismissAction, values: {} });
  return (
    <SealedLayerPortal key={request.id} surface={request.surface} modal onDismiss={dismiss}>
      <SealedRequestForm request={request} onDecide={onDecide} onDismiss={dismiss} />
    </SealedLayerPortal>
  );
}

function SealedRequestForm({
  request,
  onDecide,
  onDismiss,
}: {
  readonly request: SealedRequest;
  readonly onDecide: (decision: SealedDecision) => void;
  readonly onDismiss: () => void;
}) {
  const { id, title, description, detail, items = [], link, error, fields = [], actions } = request;
  const submitAction = actions.at(-1);
  const decide = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!submitAction) return;
    const values: Record<string, string> = {};
    for (const { name } of fields) {
      const input = event.currentTarget.elements.namedItem(name);
      if (input && "value" in input) values[name] = native?.readValue?.call(input) ?? "";
    }
    onDecide({ requestId: id, action: submitAction.id, values });
  };
  return (
    <form className="panel" onSubmit={decide}>
      <h2 id="title">{title}</h2>
      {description && <p>{description}</p>}
      {items.length > 0 && (
        <ul>
          {items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      )}
      {detail && <pre>{detail}</pre>}
      {link && (
        <p>
          <a href={link} target="_blank" rel="noopener noreferrer">
            {link}
          </a>
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {fields.map(({ name, label, placeholder, optional = false, secret = true }) => (
        <label key={name}>
          {label}
          <input
            name={name}
            type={secret ? "password" : "text"}
            placeholder={placeholder}
            required={!optional}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
      ))}
      <div className="actions">
        {actions.map((action) =>
          action === submitAction ? (
            <button key={action.id} type="submit" data-tone={action.tone}>
              {action.label}
            </button>
          ) : (
            <button
              key={action.id}
              type="button"
              data-tone={action.tone}
              onClick={() =>
                action.id === request.dismissAction
                  ? onDismiss()
                  : onDecide({ requestId: id, action: action.id, values: {} })
              }
            >
              {action.label}
            </button>
          ),
        )}
      </div>
    </form>
  );
}

function reloadWithExtensions(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete("safe");
  window.location.assign(url);
}

/**
 * Says that extensions are off, and how to turn them back on. It is in the top layer too, but the
 * page stays usable: safe mode is where a broken extension gets fixed.
 */
export function SafeModeRecoveryBar({
  onExit = reloadWithExtensions,
}: {
  readonly onExit?: () => void;
}) {
  const gt = useGT();
  return (
    <SealedLayerPortal surface="security.safe_bar" modal={false} onDismiss={() => {}}>
      <div className="bar" role="status">
        <span>{gt`Safe mode is on. No UI extension is running.`}</span>
        <button type="button" onClick={onExit}>
          {gt`Reload with extensions`}
        </button>
      </div>
    </SealedLayerPortal>
  );
}
