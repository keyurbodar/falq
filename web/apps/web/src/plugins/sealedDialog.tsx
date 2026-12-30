import {
  createSealedLayer,
  isSealedDialogOpen,
  readSealedInputValue,
  type SealedAction,
  type SealedDecision,
  type SealedRequest,
  type SealedSecretField,
} from "@falq/client-runtime/plugins";
import type { SealedSurface } from "@falq/sdk";
import { useGT } from "gt-react";
import { type FormEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useOwnerWindow } from "~/lib/ownerWindow";

export {
  isSealedDialogOpen,
  type SealedAction,
  type SealedDecision,
  type SealedRequest,
  type SealedSecretField,
};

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

export interface SealedSecurityDialogProps {
  readonly request: SealedRequest | null;
  readonly onDecide: (decision: SealedDecision) => void;
}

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
      if (input instanceof HTMLInputElement) {
        values[name] = readSealedInputValue(input);
      }
    }
    onDecide({ requestId: id, action: submitAction.id, values });
  };
  return (
    <form className="panel" onSubmit={decide}>
      <h2 id="title">{title}</h2>
      {description && <p>{description}</p>}
      {items.length > 0 && <ul>{items.map((item) => <li key={item}>{item}</li>)}</ul>}
      {detail && <pre>{detail}</pre>}
      {link && <p><a href={link} target="_blank" rel="noopener noreferrer">{link}</a></p>}
      {error && <p className="error" role="alert">{error}</p>}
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
            <button key={action.id} type="submit" data-tone={action.tone}>{action.label}</button>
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

export function SafeModeRecoveryBar({ onExit = reloadWithExtensions }: { readonly onExit?: () => void }) {
  const gt = useGT();
  return (
    <SealedLayerPortal surface="security.safe_bar" modal={false} onDismiss={() => {}}>
      <div className="bar" role="status">
        <span>{gt`Safe mode is on. No UI extension is running.`}</span>
        <button type="button" onClick={onExit}>{gt`Reload with extensions`}</button>
      </div>
    </SealedLayerPortal>
  );
}
