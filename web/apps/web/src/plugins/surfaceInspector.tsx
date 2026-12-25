import type { Disposer } from "@falq/sdk";
import { useGT } from "gt-react";
import { type ReactNode, useSyncExternalStore } from "react";

import type { ExtensionErrorReporter } from "./crashGuard";
import type { PluginLoader } from "./loader";
import type { TokenChain } from "./registry";
import { usePluginRuntime } from "./runtimeContext";

export const TOGGLE_INSPECTOR_COMMAND = "core:inspector.toggle";
export const TOGGLE_INSPECTOR_KEYS = "Mod+Shift+I";

export class InspectorState {
  readonly #listeners = new Set<() => void>();
  #open = false;

  readonly subscribe = (listener: () => void): Disposer => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  readonly isOpen = (): boolean => this.#open;

  readonly toggle = (): void => {
    this.#open = !this.#open;
    for (const listener of Array.from(this.#listeners)) listener();
  };
}

interface SurfaceInspectorProps {
  readonly state: InspectorState;
  readonly reporter: ExtensionErrorReporter;
  readonly loader: PluginLoader;
}

/** What each extension changed, in the order it applies, and what went wrong. */
export function SurfaceInspector(props: SurfaceInspectorProps) {
  const open = useSyncExternalStore(props.state.subscribe, props.state.isOpen);
  return open ? <InspectorPanel {...props} /> : null;
}

function InspectorPanel({ state, reporter, loader }: SurfaceInspectorProps) {
  const gt = useGT();
  const { registry, keybindings } = usePluginRuntime();
  const { manager } = keybindings;
  const { extensions, chains, slots, routes, conflicts, pins } = useSyncExternalStore(
    registry.subscribe,
    registry.inspect,
  );
  const errors = useSyncExternalStore(reporter.subscribe, reporter.getRecent);
  const loadStates = useSyncExternalStore(loader.subscribe, loader.getStates);
  const keyDiagnostics = useSyncExternalStore(manager.subscribe, manager.getDiagnostics);
  const failedLoads = Array.from(loadStates).flatMap(([id, load]) =>
    load.status === "failed" ? [{ id, ...load }] : [],
  );
  const pinEntries = Object.entries(pins);

  return (
    <aside
      aria-label={gt`Surface Inspector`}
      className="fixed inset-y-4 right-4 z-[100] flex w-[min(28rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground text-sm shadow-lg"
    >
      <header className="flex items-center justify-between gap-2 border-border border-b px-4 py-2">
        <h2 className="font-semibold">{gt`Surface Inspector`}</h2>
        <button
          type="button"
          className="rounded-md px-2 py-1 hover:bg-accent focus-visible:outline-2 pointer-coarse:min-h-11"
          onClick={state.toggle}
        >
          {gt`Close`}
        </button>
      </header>
      <div className="flex flex-col gap-4 overflow-y-auto p-4">
        <Section title={gt`Extensions`} empty={gt`No UI extension is running.`}>
          {extensions.map(({ id, versionHash, topoOrder, quarantine }) => (
            <Row key={id} name={id} detail={`#${topoOrder} · ${versionHash.slice(0, 12)}`}>
              {quarantine && (
                <div className="flex items-start justify-between gap-2 text-destructive-foreground">
                  <span>{gt`Quarantined: ${{ reason: quarantine.reason }}`}</span>
                  <button
                    type="button"
                    className="shrink-0 underline"
                    onClick={() => registry.retry(id)}
                  >
                    {gt`Try again`}
                  </button>
                </div>
              )}
            </Row>
          ))}
        </Section>
        {failedLoads.length > 0 && (
          <Section title={gt`Did not load`}>
            {failedLoads.map(({ id, error, activeHash }) => (
              <Row key={id} name={id} detail={error}>
                {activeHash && (
                  <span>{gt`Still running ${{ hash: activeHash.slice(0, 12) }}`}</span>
                )}
              </Row>
            ))}
          </Section>
        )}
        {conflicts.length > 0 && (
          <Section title={gt`Conflicts`}>
            {conflicts.map(({ kind, tokenId, key, severity, message }) => (
              <Row
                key={`${kind}:${tokenId}:${key}`}
                name={surfaceName(tokenId, key)}
                detail={severity}
              >
                {message}
              </Row>
            ))}
          </Section>
        )}
        <Section title={gt`Surfaces`} empty={gt`Every surface is Falq's own.`}>
          {chains.map((chain) => (
            <ChainRow key={surfaceName(chain.tokenId, chain.key)} chain={chain} />
          ))}
        </Section>
        {pinEntries.length > 0 && (
          <Section title="[ui.tokens]">
            {pinEntries.map(([surface, extId]) => (
              <Row key={surface} name={surface} detail={extId} />
            ))}
          </Section>
        )}
        <Section title={gt`Slots`} empty={gt`Every slot is empty.`}>
          {slots.map(({ slotId, entries }) => (
            <Row key={slotId} name={slotId}>
              {entries.map(({ id, extId, order }) => (
                <div key={id}>{`${order} · ${extId}`}</div>
              ))}
            </Row>
          ))}
        </Section>
        {routes.length > 0 && (
          <Section title={gt`Routes`}>
            {routes.map(({ id, path, extId, chrome }) => (
              <Row key={id} name={path} detail={`${extId} · ${chrome}`} />
            ))}
          </Section>
        )}
        {keyDiagnostics.length > 0 && (
          <Section title={gt`Keybindings`}>
            {keyDiagnostics.map(({ kind, keys, winner, message }) => (
              <Row key={`${kind}:${keys}:${winner}:${message}`} name={keys} detail={kind}>
                {message}
              </Row>
            ))}
          </Section>
        )}
        <Section title={gt`Recent errors`} empty={gt`No errors.`}>
          {errors.map(({ extId, bundleHash, surface, message, stack, count, atMs }) => (
            <Row
              key={`${extId}:${bundleHash}:${surface}:${message}`}
              name={`${extId} · ${surface}`}
              detail={`${new Date(atMs).toLocaleTimeString()} ×${count}`}
            >
              <details>
                <summary className="wrap-anywhere">{message}</summary>
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap text-xs">{stack}</pre>
              </details>
            </Row>
          ))}
        </Section>
      </div>
    </aside>
  );
}

const surfaceName = (tokenId: string, key: string) => (key === "" ? tokenId : `${tokenId}:${key}`);

function ChainRow({ chain }: { readonly chain: TokenChain }) {
  const gt = useGT();
  return (
    <Row name={surfaceName(chain.tokenId, chain.key)}>
      <ol>
        {chain.layers.map(({ id, kind, extId, priority }) => (
          <li key={id}>{`${kind} · ${extId} · ${priority}`}</li>
        ))}
        <li className="text-muted-foreground">{gt`Falq's own`}</li>
      </ol>
    </Row>
  );
}

function Section({
  title,
  empty,
  children,
}: {
  readonly title: string;
  readonly empty?: string;
  readonly children: readonly ReactNode[];
}) {
  return (
    <section>
      <h3 className="mb-1 font-medium text-muted-foreground text-xs">{title}</h3>
      {children.length === 0 ? <p>{empty}</p> : <ul className="flex flex-col gap-2">{children}</ul>}
    </section>
  );
}

function Row({
  name,
  detail,
  children,
}: {
  readonly name: string;
  readonly detail?: string;
  readonly children?: ReactNode;
}) {
  return (
    <li className="flex flex-col gap-0.5">
      <div className="flex justify-between gap-2">
        <code className="wrap-anywhere text-xs">{name}</code>
        {detail && <span className="wrap-anywhere text-muted-foreground text-xs">{detail}</span>}
      </div>
      {children}
    </li>
  );
}
