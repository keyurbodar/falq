import * as FalqSdk from "@falq/sdk";
import type { ExtensionCapability, FalqPluginSdk, PluginSetup } from "@falq/sdk";
import * as React from "react";
import * as ReactDOM from "react-dom";
import * as ReactDOMClient from "react-dom/client";
import * as ReactJsxDevRuntime from "react/jsx-dev-runtime";
import * as ReactJsxRuntime from "react/jsx-runtime";

import type { ExtensionErrorReporter } from "./crashGuard";
import type { PageSlotStore } from "./pageSlots";
import { computeTopoOrder, type ExtensionRegistrations, type PluginRegistry } from "./registry";

const LOAD_TIMEOUT_MS = 15_000;

/** What the bundler's externals shim turns `react`, `react-dom` and `@falq/sdk` imports into. */
export interface FalqSdkGlobal {
  readonly apiVersion: string;
  readonly React: typeof React;
  readonly ReactDOM: typeof ReactDOM;
  readonly ReactDOMClient: typeof ReactDOMClient;
  readonly ReactJsxRuntime: typeof ReactJsxRuntime;
  readonly ReactJsxDevRuntime: typeof ReactJsxDevRuntime;
  /** Everything `import ... from "@falq/sdk"` can name. */
  readonly sdk: typeof FalqSdk;
  /** Specifier-keyed aliases emitted by `pkg/agent/ext_builder.blood` host-externals shim. */
  readonly react: typeof React;
  readonly "react-dom": typeof ReactDOM;
  readonly "react-dom/client": typeof ReactDOMClient;
  readonly "react/jsx-runtime": typeof ReactJsxRuntime;
  readonly "react/jsx-dev-runtime": typeof ReactJsxDevRuntime;
  readonly "@falq/sdk": typeof FalqSdk;
  /** First-class cross-plugin named React Context factory & unified plugin descriptor helper. */
  readonly namedContext: typeof FalqSdk.namedContext;
  readonly defineFalqPlugin: typeof FalqSdk.defineFalqPlugin;
  readonly useLiveQuery: typeof FalqSdk.useLiveQuery;
  readonly useLiveRow: typeof FalqSdk.useLiveRow;
  readonly usePreference: typeof FalqSdk.usePreference;
  readonly usePreHold: typeof FalqSdk.usePreHold;
  /** The `sdk` that `setup` gets, for the extension whose `setup` is running and no other. */
  readonly createSdk: (extId: string) => FalqPluginSdk;
}

declare global {
  var __FALQ_SDK__: FalqSdkGlobal | undefined;
}

let settingUp: FalqPluginSdk | null = null;

/** Hands this page's own React and SDK to extension bundles. Later calls change nothing. */
export function installSdkGlobal(): FalqSdkGlobal {
  if (globalThis.__FALQ_SDK__) return globalThis.__FALQ_SDK__;
  const jsxDevRuntime: typeof ReactJsxDevRuntime = {
    ...ReactJsxDevRuntime,
    jsxDEV:
      ReactJsxDevRuntime.jsxDEV ??
      ((type: React.ElementType, props: object, key?: React.Key) =>
        ReactJsxRuntime.jsx(type, props, key)),
  };
  const value: FalqSdkGlobal = Object.freeze<FalqSdkGlobal>({
    apiVersion: FalqSdk.API_VERSION,
    React,
    ReactDOM,
    ReactDOMClient,
    ReactJsxRuntime,
    // React's production build leaves `jsxDEV` undefined, but a bundle may have been built with it.
    ReactJsxDevRuntime: jsxDevRuntime,
    sdk: FalqSdk,
    react: React,
    "react-dom": ReactDOM,
    "react-dom/client": ReactDOMClient,
    "react/jsx-runtime": ReactJsxRuntime,
    "react/jsx-dev-runtime": jsxDevRuntime,
    "@falq/sdk": FalqSdk,
    namedContext: FalqSdk.namedContext,
    defineFalqPlugin: FalqSdk.defineFalqPlugin,
    useLiveQuery: FalqSdk.useLiveQuery,
    useLiveRow: FalqSdk.useLiveRow,
    usePreference: FalqSdk.usePreference,
    usePreHold: FalqSdk.usePreHold,
    createSdk: (extId) => {
      if (settingUp?.extension.id !== extId) {
        throw new Error(`createSdk("${extId}") only works while that extension's setup runs.`);
      }
      return settingUp;
    },
  });
  // Fixed, so one extension cannot hand the next a React of its own.
  Object.defineProperty(globalThis, "__FALQ_SDK__", { value, enumerable: true });
  return value;
}

/** `?safe=1` starts Falq without any UI extension. */
export function isSafeMode(search: string = globalThis.location?.search ?? ""): boolean {
  return new URLSearchParams(search).get("safe") === "1";
}

/** One enabled UI extension, as the server lists it. */
export interface UiExtensionDescriptor {
  readonly id: string;
  /** Content hash of the bundle and its stylesheet. */
  readonly hash: string;
  readonly caps: readonly ExtensionCapability[];
  readonly hasStyle?: boolean;
  readonly requires?: readonly string[];
  readonly provides?: readonly string[];
  readonly priority?: number | undefined;
  readonly trustScope?: "user" | "workspace" | undefined;
}

export type ExtensionLoadState =
  | { readonly status: "active"; readonly hash: string }
  /** `activeHash` is the version that keeps running, when an earlier one had loaded. */
  | {
      readonly status: "failed";
      readonly hash: string;
      readonly error: string;
      readonly activeHash: string | null;
    }
  | { readonly status: "skipped"; readonly hash: string };

interface LoadedExtension {
  readonly fingerprint: string;
  readonly hash: string;
  readonly link: HTMLLinkElement | null;
  readonly dispose: (() => void) | null;
}

interface PreparedExtension extends LoadedExtension {
  readonly descriptor: UiExtensionDescriptor;
  readonly registrations: ExtensionRegistrations;
}

/** Gets the page back into the server after a download failed; false when it could not. */
type RestoreAccess = () => Promise<boolean>;

export interface PluginLoaderOptions {
  readonly registry: PluginRegistry;
  readonly reporter: ExtensionErrorReporter;
  readonly pageSlots: PageSlotStore;
  readonly createSdk: (registrations: ExtensionRegistrations) => FalqPluginSdk;
  readonly safeMode?: boolean;
  /** Origin that serves `/extensions/ui`; leave out for this page's own. */
  readonly baseUrl?: string;
  readonly importModule?: (url: string) => Promise<unknown>;
  readonly document?: Document;
}

function bundleUrl(baseUrl: string, { id, hash }: UiExtensionDescriptor, file: string): string {
  if (!/^[\w][\w.-]*$/.test(id) || !/^[\w-]+$/.test(hash)) {
    throw new Error(`"${id}" (${hash}) is not a valid extension id and hash.`);
  }
  return `${baseUrl.replace(/\/+$/, "")}/extensions/ui/${id}/${hash}/${file}`;
}

/** The setup function of `export default definePlugin(...)`, or of a plain default function. */
function readSetup(module: unknown): PluginSetup {
  const exported = (module as { readonly default?: unknown } | null)?.default;
  if (typeof exported === "function") return exported as PluginSetup;
  const setup = (exported as { readonly setup?: unknown } | null | undefined)?.setup;
  if (typeof setup === "function") return setup as PluginSetup;
  throw new Error("The bundle's default export is not definePlugin(...).");
}

async function withTimeout<Value>(promise: Promise<Value>, what: string): Promise<Value> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} took longer than ${LOAD_TIMEOUT_MS / 1_000} seconds.`)),
      LOAD_TIMEOUT_MS,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Loads extensions and swaps them in place. The version that is running stays untouched until its
 * successor's code, stylesheet and setup have all succeeded, so a broken build changes nothing.
 */
export class PluginLoader {
  readonly safeMode: boolean;
  readonly #options: PluginLoaderOptions;
  readonly #document: Document;
  readonly #import: (url: string) => Promise<unknown>;
  readonly #loaded = new Map<string, LoadedExtension>();
  readonly #listeners = new Set<() => void>();
  #states: ReadonlyMap<string, ExtensionLoadState> = new Map();
  #queued: {
    readonly descriptors: readonly UiExtensionDescriptor[];
    readonly restoreAccess: RestoreAccess | undefined;
  } | null = null;
  #running: Promise<void> | null = null;

  constructor(options: PluginLoaderOptions) {
    this.#options = options;
    this.#document = options.document ?? document;
    this.#import = options.importModule ?? ((url) => import(/* @vite-ignore */ url));
    this.safeMode = options.safeMode ?? isSafeMode();
    installSdkGlobal();
  }

  readonly subscribe = (listener: () => void): FalqSdk.Disposer => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  readonly getStates = (): ReadonlyMap<string, ExtensionLoadState> => this.#states;

  /**
   * Makes the running extensions match `descriptors`. Calls run one at a time, and one that is
   * overtaken while it waits is skipped for the newest. With `restoreAccess`, a download that fails
   * is tried once more after it.
   */
  apply(
    descriptors: readonly UiExtensionDescriptor[],
    restoreAccess?: RestoreAccess,
  ): Promise<void> {
    this.#queued = { descriptors, restoreAccess };
    this.#running ??= this.#drain().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #drain(): Promise<void> {
    while (this.#queued) {
      const next = this.#queued;
      this.#queued = null;
      await this.#applyNow(next.descriptors, next.restoreAccess);
    }
  }

  async #applyNow(
    descriptors: readonly UiExtensionDescriptor[],
    restoreAccess: RestoreAccess | undefined,
  ): Promise<void> {
    const { registry, pageSlots } = this.#options;
    const states = new Map<string, ExtensionLoadState>();
    if (this.safeMode) {
      for (const { id, hash } of descriptors) states.set(id, { status: "skipped", hash });
      this.#setStates(states);
      return;
    }

    const { order, cyclic, missing } = computeTopoOrder(descriptors);
    for (const id of cyclic) this.#warn(id, `"${id}" is part of a dependency cycle.`);
    for (const { extId, requires } of missing) {
      this.#warn(extId, `"${extId}" requires "${requires}", which is not enabled.`);
    }
    const sorted = descriptors.toSorted((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    const changed = sorted.filter(
      (descriptor) => this.#loaded.get(descriptor.id)?.fingerprint !== fingerprintOf(descriptor),
    );
    // Downloads overlap; setups run in dependency order.
    const downloads = changed.map((descriptor) => ({
      descriptor,
      download: this.#download(descriptor).catch(async (error: unknown) => {
        if (!(await restoreAccess?.())) throw error;
        // Browsers may remember that a module failed, but not at another address.
        return this.#download(descriptor, "?retry=1");
      }),
    }));
    // A download that fails while an earlier setup runs is handled when its turn comes.
    for (const { download } of downloads) download.catch(() => {});
    const prepared: PreparedExtension[] = [];
    for (const { descriptor, download } of downloads) {
      const { id, hash } = descriptor;
      try {
        prepared.push(await this.#prepare(descriptor, order.get(id) ?? 0, await download));
        states.set(id, { status: "active", hash });
      } catch (error) {
        this.#options.reporter.report({ extId: id, bundleHash: hash, surface: "load" }, error);
        states.set(id, {
          status: "failed",
          hash,
          error: error instanceof Error ? error.message : String(error),
          activeHash: this.#loaded.get(id)?.hash ?? null,
        });
      }
    }
    for (const { id, hash } of sorted) {
      if (!states.has(id)) states.set(id, { status: "active", hash });
    }

    const wanted = new Set(descriptors.map(({ id }) => id));
    const removed = Array.from(this.#loaded).filter(([id]) => !wanted.has(id));
    const retired: Array<readonly [id: string, extension: LoadedExtension]> = [...removed];
    // One update for everything: React draws the new versions in the frame that has their styles.
    registry.update(() => {
      registry.setTopoOrder(order);
      for (const [id] of removed) {
        registry.deactivate(id);
        pageSlots.clearExtension(id);
        this.#loaded.delete(id);
      }
      for (const { descriptor, registrations, ...extension } of prepared) {
        const previous = this.#loaded.get(descriptor.id);
        if (previous) retired.push([descriptor.id, previous]);
        if (extension.link) extension.link.media = "all";
        registry.activate(registrations);
        this.#loaded.set(descriptor.id, extension);
      }
    });
    this.#retireLinks(retired.flatMap(([, { link }]) => link ?? []));
    for (const [id, { dispose, hash }] of retired) this.#dispose(id, hash, dispose);
    this.#setStates(states);
  }

  async #download(descriptor: UiExtensionDescriptor, query = "") {
    const { baseUrl = "" } = this.#options;
    const link = descriptor.hasStyle ? this.#insertLink(descriptor, query) : null;
    try {
      const [module] = await Promise.all([
        withTimeout(
          this.#import(bundleUrl(baseUrl, descriptor, `index.js${query}`)),
          "Loading the bundle",
        ),
        link && withTimeout(link.loaded, "Loading the stylesheet"),
      ]);
      return { setup: readSetup(module), link: link?.element ?? null };
    } catch (error) {
      link?.element.remove();
      throw error;
    }
  }

  /** Downloads the stylesheet without applying it: `not all` matches no screen. */
  #insertLink(descriptor: UiExtensionDescriptor, query: string) {
    const element = this.#document.createElement("link");
    element.rel = "stylesheet";
    element.media = "not all";
    element.href = bundleUrl(this.#options.baseUrl ?? "", descriptor, `style.css${query}`);
    element.dataset.falqExt = descriptor.id;
    element.dataset.falqHash = descriptor.hash;
    const loaded = new Promise<void>((resolve, reject) => {
      element.addEventListener("load", () => resolve(), { once: true });
      element.addEventListener("error", () => reject(new Error("The stylesheet did not load.")), {
        once: true,
      });
    });
    // Beside the version it replaces, so extensions keep their order in the cascade.
    const previous = this.#loaded.get(descriptor.id)?.link;
    if (previous?.isConnected) previous.after(element);
    else this.#document.head.append(element);
    return { element, loaded };
  }

  async #prepare(
    descriptor: UiExtensionDescriptor,
    topoOrder: number,
    { setup, link }: { readonly setup: PluginSetup; readonly link: HTMLLinkElement | null },
  ): Promise<PreparedExtension> {
    const { registry, createSdk } = this.#options;
    const registrations = registry.stage({
      id: descriptor.id,
      versionHash: descriptor.hash,
      topoOrder,
      priority: descriptor.priority,
      caps: new Set(descriptor.caps),
      ...(descriptor.trustScope ? { trustScope: descriptor.trustScope } : {}),
    });
    try {
      const sdk = createSdk(registrations);
      settingUp = sdk;
      const dispose = await withTimeout(Promise.resolve(setup(sdk)), "The extension's setup");
      return {
        descriptor,
        registrations,
        fingerprint: fingerprintOf(descriptor),
        hash: descriptor.hash,
        link,
        dispose: typeof dispose === "function" ? dispose : null,
      };
    } catch (error) {
      registrations.setState("retired");
      link?.remove();
      throw error;
    } finally {
      settingUp = null;
    }
  }

  /** Old and new styles overlap for two frames, so no frame is ever drawn without either. */
  #retireLinks(links: readonly HTMLLinkElement[]): void {
    const view = this.#document.defaultView;
    if (links.length === 0 || !view) return;
    view.requestAnimationFrame(() =>
      view.requestAnimationFrame(() => {
        for (const link of links) link.remove();
      }),
    );
  }

  #dispose(extId: string, bundleHash: string, dispose: (() => void) | null): void {
    try {
      dispose?.();
    } catch (error) {
      this.#options.reporter.report({ extId, bundleHash, surface: "dispose" }, error);
    }
  }

  #warn(extId: string, message: string): void {
    this.#options.reporter.report({ extId, bundleHash: "", surface: "load" }, new Error(message));
  }

  #setStates(states: ReadonlyMap<string, ExtensionLoadState>): void {
    this.#states = states;
    for (const listener of Array.from(this.#listeners)) listener();
  }
}

/** What makes an extension load again: its code, or what the user granted or set for it. */
function fingerprintOf({ hash, caps, priority, hasStyle }: UiExtensionDescriptor): string {
  return JSON.stringify([hash, caps.toSorted(), priority ?? null, hasStyle ?? false]);
}
