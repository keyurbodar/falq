import type { ComponentType } from "react";

import {
  type AppOptions,
  CapabilityDeniedError,
  type CommandDefinition,
  type Disposer,
  type ExtensionCapability,
  getSlot,
  getToken,
  isReservedCommandId,
  isSealedSurface,
  type KeybindingDefinition,
  type ModalComponentProps,
  type ModalHandle,
  ReservedCommandError,
  type RouteComponentProps,
  SealedSurfaceError,
  type Slot,
  type SlotContributionMap,
  type SlotId,
  type SlotOptions,
  type Token,
  type TokenComponent,
  type TokenId,
  WILDCARD_KEY,
} from "@falq/sdk";

export {
  ThreadPaneScope,
  ThreadPaneScopeContext,
  type ThreadPaneScopeValue,
  usePaneScope,
  usePaneThreadId,
} from "./paneScope";

/** In `[ui.tokens]`, pins a token to Falq's own component. */
export const BUILTIN_PIN = "builtin";
const DEFAULT_SLOT_ORDER = 100;

export interface ExtensionMeta {
  readonly id: string;
  readonly versionHash: string;
  /** Position in dependency order, from `computeTopoOrder`. `setTopoOrder` can move it later. */
  readonly topoOrder: number;
  /** `[extensions.<id>] priority`. The user's number replaces the ones the extension passes. */
  readonly priority?: number | undefined;
  /** `[caps]`. What is not granted is denied. */
  readonly caps: ReadonlySet<ExtensionCapability>;
}

export interface TokenLayer {
  /** Changes whenever the layer's code does, so React remounts it. */
  readonly id: string;
  readonly kind: "wrap" | "replace";
  readonly extId: string;
  readonly versionHash: string;
  readonly key: string;
  readonly priority: number;
  /** Takes the token's props and `BuiltIn`. The outlet that resolved the token passes them. */
  readonly component: ComponentType<never>;
}

/** Layers from the outermost in. Falq's own component sits below the last one. */
export interface TokenChain {
  readonly tokenId: TokenId;
  readonly key: string;
  readonly layers: readonly TokenLayer[];
}

export interface SlotEntry<Id extends SlotId = SlotId> {
  readonly id: string;
  readonly extId: string;
  readonly versionHash: string;
  readonly order: number;
  readonly contribution: SlotContributionMap[Id];
}

export interface PluginRoute {
  readonly id: string;
  readonly extId: string;
  readonly versionHash: string;
  readonly kind: "page" | "app";
  readonly path: string;
  readonly chrome: "app" | "full";
  readonly title: string | undefined;
  readonly component: ComponentType<RouteComponentProps>;
}

export interface PluginRouteMatch {
  readonly route: PluginRoute;
  readonly params: Readonly<Record<string, string>>;
}

export interface OpenModal {
  readonly id: string;
  readonly extId: string;
  readonly versionHash: string;
  readonly modalId: string;
  readonly component: ComponentType<ModalComponentProps<object>>;
  readonly props: object;
  readonly close: () => void;
}

export interface PluginCommand extends CommandDefinition {
  readonly extId: string;
}

export interface PluginKeybinding extends KeybindingDefinition {
  readonly extId: string;
  readonly priority: number;
  readonly topoOrder: number;
}

export interface TokenConflictCandidate {
  readonly extId: string;
  readonly priority: number;
  readonly topoOrder: number;
}

/** Several extensions replace one surface, or a `[ui.tokens]` pin names one that does not. */
export interface TokenConflictDiagnostic {
  readonly kind: "replace-conflict" | "pin-unresolved";
  /** `info` once the user pinned a winner, else `warning`. */
  readonly severity: "info" | "warning";
  readonly tokenId: string;
  readonly key: string;
  readonly candidates: readonly TokenConflictCandidate[];
  /** Null when Falq's own component is used. */
  readonly winner: string | null;
  readonly resolvedBy: "user-pin" | "priority" | "topo-order";
  readonly message: string;
}

export interface QuarantineRecord {
  readonly extId: string;
  readonly versionHash: string;
  readonly reason: string;
  readonly atMs: number;
}

interface LayerRecord extends TokenLayer {
  readonly tokenId: TokenId;
  readonly seq: number;
}

interface SlotRecord extends SlotEntry {
  readonly slotId: SlotId;
  readonly seq: number;
}

interface RouteRecord extends PluginRoute {
  readonly segments: readonly string[];
}

interface ExtensionRecord {
  readonly meta: ExtensionMeta;
  readonly layers: Set<LayerRecord>;
  readonly slots: Set<SlotRecord>;
  readonly routes: Set<RouteRecord>;
  readonly modals: Map<string, ComponentType<ModalComponentProps<object>>>;
  readonly commands: Map<string, PluginCommand>;
  readonly keybindings: Set<Omit<PluginKeybinding, "topoOrder">>;
}

export class PluginRegistrationError extends Error {
  override readonly name = "PluginRegistrationError";
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const pinKey = (tokenId: string, key: string) => (key === "" ? tokenId : `${tokenId}:${key}`);

function normalizeKey(tokenId: TokenId, key: string): string {
  const trimmed = key.trim();
  if (tokenId === "renderer.fileViewer") return trimmed.replace(/^\./, "").toLowerCase();
  // `ts` and `TS` are one fence language; tool names and part types are case-sensitive.
  return tokenId === "renderer.codeBlock" ? trimmed.toLowerCase() : trimmed;
}

function parseRoutePath(prefix: "/p/" | "/app/", path: string): readonly string[] {
  const segments = path.split("/").slice(1);
  const valid =
    path.startsWith(prefix) &&
    segments.length > 1 &&
    segments.every((segment, index) =>
      /^(?:[\w.~-]+|:[A-Za-z_]\w*)$/.test(segment)
        ? segment !== "." && segment !== ".."
        : segment === "*" && index === segments.length - 1 && index > 1,
    );
  if (!valid) {
    throw new PluginRegistrationError(
      `"${path}" is not a valid route: expected ${prefix}name, with optional :params and a last *.`,
    );
  }
  return segments;
}

function matchSegments(
  pattern: readonly string[],
  segments: readonly string[],
): Record<string, string> | null {
  const wildcard = pattern.at(-1) === "*";
  if (wildcard ? segments.length < pattern.length : segments.length !== pattern.length) return null;
  const params: Record<string, string> = {};
  for (const [index, part] of pattern.entries()) {
    const segment = segments[index] ?? "";
    if (part === "*") {
      params["*"] = segments.slice(index).join("/");
      return params;
    }
    if (part.startsWith(":")) {
      if (segment === "") return null;
      params[part.slice(1)] = segment;
    } else if (part !== segment) return null;
  }
  return params;
}

/** Literal segments beat params, and params beat `*`, from the left. */
function compareSpecificity(a: RouteRecord, b: RouteRecord): number {
  const rank = (segment: string | undefined) =>
    segment === undefined ? 3 : segment === "*" ? 2 : segment.startsWith(":") ? 1 : 0;
  for (let index = 0; index < Math.max(a.segments.length, b.segments.length); index++) {
    const difference = rank(a.segments[index]) - rank(b.segments[index]);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * One version of one extension's registrations. It collects them off to the side while `setup`
 * runs, so a setup that throws changes nothing. `PluginRegistry.activate` puts all of it live at
 * once; from then on each call applies immediately.
 */
export class ExtensionRegistrations {
  readonly meta: ExtensionMeta;
  readonly #registry: PluginRegistry;
  readonly #record: ExtensionRecord;
  readonly #epoch: number;
  #state: "staged" | "live" | "retired" = "staged";
  #seq = 0;

  constructor(registry: PluginRegistry, meta: ExtensionMeta, epoch: number) {
    this.#registry = registry;
    this.#epoch = epoch;
    this.meta = meta;
    this.#record = {
      meta,
      layers: new Set(),
      slots: new Set(),
      routes: new Set(),
      modals: new Map(),
      commands: new Map(),
      keybindings: new Set(),
    };
  }

  get retired(): boolean {
    return this.#state === "retired";
  }

  /** For the registry only. */
  setState(state: "live" | "retired"): ExtensionRecord {
    this.#state = state;
    return this.#record;
  }

  requireCap(capability: ExtensionCapability, action: string): void {
    if (!this.meta.caps.has(capability)) {
      throw new CapabilityDeniedError(capability, this.meta.id, action);
    }
  }

  #add(add: () => void, remove: () => void): Disposer {
    if (this.#state === "retired") {
      throw new PluginRegistrationError(
        `Extension "${this.meta.id}" was swapped or unloaded; its old code cannot register more.`,
      );
    }
    const apply = (change: () => void) =>
      this.#state === "live" ? this.#registry.update(change) : change();
    apply(add);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      apply(remove);
    };
  }

  #nextId(): { readonly id: string; readonly seq: number } {
    const seq = this.#seq++;
    return { id: `${this.meta.id}:${this.meta.versionHash}:${this.#epoch}:${seq}`, seq };
  }

  #rejectSealed(id: string): void {
    if (isSealedSurface(id)) throw new SealedSurfaceError(id, this.meta.id);
  }

  addLayer<Id extends TokenId>(
    kind: "wrap" | "replace",
    token: Token<Id>,
    component: TokenComponent<Id>,
    options: { readonly key?: string | undefined; readonly priority?: number | undefined } = {},
  ): Disposer {
    // Read once: a forged descriptor could answer differently the second time.
    const requested = String((token as { readonly id?: unknown } | undefined)?.id);
    this.#rejectSealed(requested);
    const known = getToken(requested);
    if (!known) throw new PluginRegistrationError(`There is no token "${requested}".`);
    this.requireCap("ui_replace", `${kind} "${known.id}"`);
    if (!known.keyed && options.key !== undefined) {
      throw new PluginRegistrationError(`Token "${known.id}" does not take a key.`);
    }
    const priority = this.meta.priority ?? options.priority ?? 0;
    if (!Number.isFinite(priority)) {
      throw new PluginRegistrationError(`Priority must be a finite number, got ${priority}.`);
    }
    const key = known.keyed ? normalizeKey(known.id, options.key ?? WILDCARD_KEY) : "";
    if (known.keyed && key === "") {
      throw new PluginRegistrationError(`Token "${known.id}" needs a key, or "*" for all.`);
    }
    const record: LayerRecord = {
      ...this.#nextId(),
      kind,
      tokenId: known.id,
      extId: this.meta.id,
      versionHash: this.meta.versionHash,
      key,
      priority,
      component: component as ComponentType<never>,
    };
    const { layers } = this.#record;
    return this.#add(
      () => void layers.add(record),
      () => void layers.delete(record),
    );
  }

  addSlot<Id extends SlotId>(
    slot: Slot<Id>,
    contribution: SlotContributionMap[Id],
    options: SlotOptions = {},
  ): Disposer {
    const requested = String((slot as { readonly id?: unknown } | undefined)?.id);
    this.#rejectSealed(requested);
    const known = getSlot(requested);
    if (!known) throw new PluginRegistrationError(`There is no slot "${requested}".`);
    this.requireCap("ui_slots", `fill "${known.id}"`);
    const order = options.order ?? DEFAULT_SLOT_ORDER;
    if (!Number.isFinite(order)) {
      throw new PluginRegistrationError(`Order must be a finite number, got ${order}.`);
    }
    const record: SlotRecord = {
      ...this.#nextId(),
      slotId: known.id,
      extId: this.meta.id,
      versionHash: this.meta.versionHash,
      order,
      contribution,
    };
    const { slots } = this.#record;
    return this.#add(
      () => void slots.add(record),
      () => void slots.delete(record),
    );
  }

  addRoute(
    kind: "page" | "app",
    path: string,
    component: ComponentType<RouteComponentProps>,
    options: AppOptions = {},
  ): Disposer {
    this.requireCap("ui_slots", `add the route "${path}"`);
    const segments = parseRoutePath(kind === "page" ? "/p/" : "/app/", path);
    const record: RouteRecord = {
      id: this.#nextId().id,
      extId: this.meta.id,
      versionHash: this.meta.versionHash,
      kind,
      path,
      segments,
      chrome: kind === "app" ? (options.chrome ?? "app") : "app",
      title: options.title,
      component,
    };
    const { routes } = this.#record;
    return this.#add(
      () => void routes.add(record),
      () => void routes.delete(record),
    );
  }

  addModal<Props extends object>(
    id: string,
    component: ComponentType<ModalComponentProps<Props>>,
  ): ModalHandle<Props> {
    this.#rejectSealed(id);
    this.requireCap("ui_slots", `add the modal "${id}"`);
    const { modals } = this.#record;
    if (modals.has(id)) {
      throw new PluginRegistrationError(`Modal "${id}" is already registered.`);
    }
    const erased = component as ComponentType<ModalComponentProps<object>>;
    const close = () => this.#registry.closeModal(this.meta.id, id);
    const remove = this.#add(
      () => void modals.set(id, erased),
      () => void modals.delete(id),
    );
    return {
      open: (props) => {
        // A handle kept by old code must not open what a newer version registered.
        if (this.#state !== "live" || modals.get(id) !== erased) return;
        this.#registry.openModal({
          id: this.#nextId().id,
          extId: this.meta.id,
          versionHash: this.meta.versionHash,
          modalId: id,
          component: erased,
          props,
          close,
        });
      },
      close: () => {
        if (this.#state === "live") close();
      },
      dispose: () => {
        if (this.#state === "live") close();
        remove();
      },
    };
  }

  /** `open` becomes `<ext>:open`. Another extension's namespace, like `core:`, is refused. */
  #ownCommandId(id: string): string {
    if (isReservedCommandId(id)) throw new ReservedCommandError(id, this.meta.id);
    const [namespace, name] = id.includes(":")
      ? [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)]
      : [this.meta.id, id];
    if (namespace !== this.meta.id || !/^[\w.-]+$/.test(name)) {
      throw new PluginRegistrationError(
        `"${id}" is not a command id of "${this.meta.id}": use a plain name such as "open".`,
      );
    }
    return `${namespace}:${name}`;
  }

  addCommand(command: CommandDefinition): Disposer {
    const id = this.#ownCommandId(command.id);
    this.#rejectSealed(command.id);
    this.requireCap("commands", `register the command "${id}"`);
    const { commands } = this.#record;
    if (commands.has(id)) {
      throw new PluginRegistrationError(`Command "${id}" is already registered.`);
    }
    const record: PluginCommand = { ...command, id, extId: this.meta.id };
    return this.#add(
      () => void commands.set(id, record),
      () => void commands.delete(id),
    );
  }

  addKeybinding(keybinding: KeybindingDefinition): Disposer {
    this.requireCap("commands", `bind "${keybinding.keys}"`);
    // A key may run any extension's command, or one of Falq's that is not a security decision.
    const command = keybinding.command.includes(":")
      ? keybinding.command.trim()
      : this.#ownCommandId(keybinding.command);
    rejectSealedCommand(command, this.meta.id);
    const record: Omit<PluginKeybinding, "topoOrder"> = {
      ...keybinding,
      command,
      extId: this.meta.id,
      priority: this.meta.priority ?? 0,
    };
    const { keybindings } = this.#record;
    return this.#add(
      () => void keybindings.add(record),
      () => void keybindings.delete(record),
    );
  }
}

/** `core:security.*` commands answer approvals and prompts, which only the user may do. */
export function rejectSealedCommand(command: string, extId: string): void {
  if (isReservedCommandId(command) && isSealedSurface(command.slice(command.indexOf(":") + 1))) {
    throw new SealedSurfaceError(command, extId);
  }
}

/** Every UI registration of every extension, resolved the same way whatever order they load in. */
export class PluginRegistry {
  readonly #extensions = new Map<string, ExtensionRegistrations>();
  readonly #records = new Map<string, ExtensionRecord>();
  readonly #epochs = new Map<string, number>();
  readonly #retryNonces = new Map<string, number>();
  readonly #topoOrder = new Map<string, number>();
  readonly #quarantined = new Map<string, QuarantineRecord>();
  readonly #listeners = new Set<() => void>();
  readonly #chains = new Map<string, TokenChain>();
  readonly #slotEntries = new Map<SlotId, readonly SlotEntry[]>();
  // Resolved values stay the same object while their content does, so outlets that a change does
  // not concern skip their render.
  readonly #staleChains = new Map<string, TokenChain>();
  readonly #staleSlots = new Map<SlotId, readonly SlotEntry[]>();
  readonly #routeMatches = new Map<string, PluginRouteMatch | null>();
  #inspection: RegistryInspection | null = null;
  #commands: ReadonlyMap<string, PluginCommand> | null = null;
  #keybindings: readonly PluginKeybinding[] | null = null;
  #pins: Readonly<Record<string, string>> = {};
  #openModals: readonly OpenModal[] = [];
  #version = 0;
  #updateDepth = 0;

  readonly subscribe = (listener: () => void): Disposer => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  readonly getVersion = (): number => this.#version;

  /** Applies `change` and tells listeners once, after the outermost update. */
  update(change: () => void): void {
    this.#updateDepth++;
    try {
      change();
    } finally {
      this.#updateDepth--;
      for (const [key, chain] of this.#chains) this.#staleChains.set(key, chain);
      for (const [key, entries] of this.#slotEntries) this.#staleSlots.set(key, entries);
      this.#chains.clear();
      this.#slotEntries.clear();
      this.#routeMatches.clear();
      this.#inspection = null;
      this.#commands = null;
      this.#keybindings = null;
      if (this.#updateDepth === 0) {
        this.#version++;
        for (const listener of Array.from(this.#listeners)) listener();
      }
    }
  }

  /** Starts collecting registrations for a version that is not live yet. */
  stage(meta: ExtensionMeta): ExtensionRegistrations {
    // Each apply gets its own number, so re-applying the same bundle still remounts.
    const epoch = (this.#epochs.get(meta.id) ?? 0) + 1;
    this.#epochs.set(meta.id, epoch);
    return new ExtensionRegistrations(this, meta, epoch);
  }

  /** Puts a staged version live in place of the extension's previous one, in one update. */
  activate(next: ExtensionRegistrations): void {
    const { id, versionHash } = next.meta;
    this.update(() => {
      this.#extensions.get(id)?.setState("retired");
      this.#extensions.set(id, next);
      this.#topoOrder.set(id, next.meta.topoOrder);
      this.#records.set(id, next.setState("live"));
      this.#closeModalsOf(id);
      // New code gets a new chance.
      if (this.#quarantined.get(id)?.versionHash !== versionHash) this.#quarantined.delete(id);
    });
  }

  deactivate(extId: string): void {
    const current = this.#extensions.get(extId);
    if (!current) return;
    this.update(() => {
      current.setState("retired");
      this.#extensions.delete(extId);
      this.#records.delete(extId);
      this.#quarantined.delete(extId);
      this.#closeModalsOf(extId);
    });
  }

  /** Moves live extensions to their place in a new dependency order, without remounting them. */
  setTopoOrder(order: ReadonlyMap<string, number>): void {
    if (Array.from(order).every(([id, rank]) => this.#topoOrder.get(id) === rank)) return;
    this.update(() => {
      for (const [id, rank] of order) this.#topoOrder.set(id, rank);
    });
  }

  readonly #compareExtensions = (a: string, b: string): number =>
    (this.#topoOrder.get(a) ?? 0) - (this.#topoOrder.get(b) ?? 0) || compareText(a, b);

  /** `(priority desc, topoOrder)`, then id and call order so equal numbers still sort one way. */
  readonly #compareLayers = (a: LayerRecord, b: LayerRecord): number =>
    b.priority - a.priority || this.#compareExtensions(a.extId, b.extId) || a.seq - b.seq;

  /** `[ui.tokens]`: token id, or `token:key`, to extension id or `builtin`. */
  setTokenPins(pins: Readonly<Record<string, string>>): void {
    this.update(() => {
      this.#pins = { ...pins };
    });
  }

  quarantine(extId: string, reason: string): void {
    const meta = this.#records.get(extId)?.meta;
    if (!meta || this.#quarantined.has(extId)) return;
    this.update(() => {
      this.#quarantined.set(extId, {
        extId,
        versionHash: meta.versionHash,
        reason,
        atMs: Date.now(),
      });
      this.#closeModalsOf(extId);
    });
  }

  isQuarantined(extId: string): boolean {
    return this.#quarantined.has(extId);
  }

  /** Lifts a quarantine and makes every crashed boundary of the extension try again. */
  retry(extId: string): void {
    this.update(() => {
      this.#quarantined.delete(extId);
      this.#retryNonces.set(extId, (this.#retryNonces.get(extId) ?? 0) + 1);
    });
  }

  /** `versionHash:retryNonce`: the only thing that resets a crashed boundary. */
  getResetKey(extId: string): string {
    const hash = this.#records.get(extId)?.meta.versionHash ?? "";
    return `${hash}:${this.#retryNonces.get(extId) ?? 0}`;
  }

  /** How many times the extension was applied. */
  getApplyEpoch(extId: string): number {
    return this.#epochs.get(extId) ?? 0;
  }

  *#active(): Generator<ExtensionRecord> {
    for (const [extId, record] of this.#records) {
      if (!this.#quarantined.has(extId)) yield record;
    }
  }

  #layersOf(tokenId: TokenId): LayerRecord[] {
    const layers: LayerRecord[] = [];
    for (const record of this.#active()) {
      for (const layer of record.layers) if (layer.tokenId === tokenId) layers.push(layer);
    }
    return layers.toSorted(this.#compareLayers);
  }

  /** The `replace` that wins one key, by pin and then by order. */
  #resolveReplace(tokenId: TokenId, key: string, layers: readonly LayerRecord[]) {
    // An extension that replaces the same key twice means its last call.
    const byExtension = new Map<string, LayerRecord>();
    for (const layer of layers) {
      if (layer.kind !== "replace" || layer.key !== key) continue;
      const existing = byExtension.get(layer.extId);
      if (!existing || layer.seq > existing.seq) byExtension.set(layer.extId, layer);
    }
    const candidates = Array.from(byExtension.values()).toSorted(this.#compareLayers);
    const pin = this.#pins[pinKey(tokenId, key)] ?? this.#pins[tokenId];
    const pinned = pin === undefined ? undefined : byExtension.get(pin);
    const pinnedToBuiltIn = pin === BUILTIN_PIN;
    return {
      candidates,
      pin,
      pinHonored: pinned !== undefined || pinnedToBuiltIn,
      winner: pinnedToBuiltIn ? undefined : (pinned ?? candidates[0]),
    };
  }

  /**
   * The layers of a surface. Every matching `wrap` is outside the `replace` that won the exact key,
   * which is outside the one that won `*`.
   */
  resolveToken<Id extends TokenId>(token: Token<Id>, key?: string): TokenChain {
    const resolvedKey = token.keyed ? normalizeKey(token.id, key ?? WILDCARD_KEY) : "";
    const cacheKey = pinKey(token.id, resolvedKey);
    const cached = this.#chains.get(cacheKey);
    if (cached) return cached;

    const layers = this.#layersOf(token.id);
    const wraps = layers.filter(
      (layer) => layer.kind === "wrap" && (layer.key === resolvedKey || layer.key === WILDCARD_KEY),
    );
    const keys = new Set(token.keyed ? [resolvedKey, WILDCARD_KEY] : [resolvedKey]);
    const replaces: LayerRecord[] = [];
    for (const candidateKey of keys) {
      const { winner, pin } = this.#resolveReplace(token.id, candidateKey, layers);
      if (winner) replaces.push(winner);
      // Pinning a key to Falq's own component means it, not another extension's wildcard.
      else if (pin === BUILTIN_PIN) break;
    }
    const next: TokenChain = {
      tokenId: token.id,
      key: resolvedKey,
      layers: [...wraps, ...replaces],
    };
    const previous = this.#staleChains.get(cacheKey);
    const chain = previous && sameIds(previous.layers, next.layers) ? previous : next;
    this.#chains.set(cacheKey, chain);
    return chain;
  }

  resolveSlot<Id extends SlotId>(slot: Slot<Id>): readonly SlotEntry<Id>[] {
    const cached = this.#slotEntries.get(slot.id);
    if (cached) return cached as readonly SlotEntry<Id>[];
    const records: SlotRecord[] = [];
    for (const extension of this.#active()) {
      for (const entry of extension.slots) if (entry.slotId === slot.id) records.push(entry);
    }
    const next = records.toSorted(
      (a, b) => a.order - b.order || this.#compareExtensions(a.extId, b.extId) || a.seq - b.seq,
    );
    const previous = this.#staleSlots.get(slot.id);
    const entries: readonly SlotEntry[] = previous && sameIds(previous, next) ? previous : next;
    this.#slotEntries.set(slot.id, entries);
    return entries as readonly SlotEntry<Id>[];
  }

  getRoutes(): readonly PluginRoute[] {
    return Array.from(this.#active(), (extension) => Array.from(extension.routes))
      .flat()
      .toSorted((a, b) => compareSpecificity(a, b) || this.#compareExtensions(a.extId, b.extId));
  }

  /**
   * The page or app at `pathname`, for the host's `/p/*` and `/app/*` routes. The same object until
   * the registry changes.
   */
  matchRoute(pathname: string): PluginRouteMatch | null {
    let match = this.#routeMatches.get(pathname);
    if (match === undefined) this.#routeMatches.set(pathname, (match = this.#findRoute(pathname)));
    return match;
  }

  #findRoute(pathname: string): PluginRouteMatch | null {
    let segments: string[];
    try {
      segments = pathname.replace(/\/$/, "").split("/").slice(1).map(decodeURIComponent);
    } catch {
      return null;
    }
    for (const route of this.getRoutes() as readonly RouteRecord[]) {
      const params = matchSegments(route.segments, segments);
      if (params) return { route, params };
    }
    return null;
  }

  getOpenModals = (): readonly OpenModal[] => this.#openModals;

  openModal(modal: OpenModal): void {
    if (this.#quarantined.has(modal.extId)) return;
    this.update(() => {
      this.#openModals = [
        ...this.#openModals.filter(
          (open) => open.extId !== modal.extId || open.modalId !== modal.modalId,
        ),
        modal,
      ];
    });
  }

  closeModal(extId: string, modalId: string): void {
    const remaining = this.#openModals.filter(
      (open) => open.extId !== extId || open.modalId !== modalId,
    );
    if (remaining.length === this.#openModals.length) return;
    this.update(() => {
      this.#openModals = remaining;
    });
  }

  #closeModalsOf(extId: string): void {
    this.#openModals = this.#openModals.filter((open) => open.extId !== extId);
  }

  getCommands(): ReadonlyMap<string, PluginCommand> {
    this.#commands ??= new Map(
      Array.from(this.#active(), (extension) => Array.from(extension.commands)).flat(),
    );
    return this.#commands;
  }

  getKeybindings(): readonly PluginKeybinding[] {
    this.#keybindings ??= Array.from(this.#active(), (extension) =>
      Array.from(extension.keybindings, (binding) => ({
        ...binding,
        topoOrder: this.#topoOrder.get(binding.extId) ?? 0,
      })),
    ).flat();
    return this.#keybindings;
  }

  getTokenConflicts(): readonly TokenConflictDiagnostic[] {
    const diagnostics: TokenConflictDiagnostic[] = [];
    const contested = new Map<string, { tokenId: TokenId; key: string }>();
    for (const extension of this.#active()) {
      for (const { kind, tokenId, key } of extension.layers) {
        if (kind === "replace") contested.set(pinKey(tokenId, key), { tokenId, key });
      }
    }
    const usedPins = new Set<string>();
    for (const { tokenId, key } of contested.values()) {
      const { candidates, pinHonored, winner } = this.#resolveReplace(
        tokenId,
        key,
        this.#layersOf(tokenId),
      );
      if (pinHonored) {
        usedPins.add(
          this.#pins[pinKey(tokenId, key)] === undefined ? tokenId : pinKey(tokenId, key),
        );
      }
      const [first, second] = candidates;
      if (!first || !second) continue;
      const resolvedBy = pinHonored
        ? "user-pin"
        : first.priority === second.priority
          ? "topo-order"
          : "priority";
      const surface = pinKey(tokenId, key);
      const names = candidates.map(({ extId }) => extId).join(", ");
      diagnostics.push({
        kind: "replace-conflict",
        severity: pinHonored ? "info" : "warning",
        tokenId,
        key,
        candidates: candidates.map(({ extId, priority }) => ({
          extId,
          priority,
          topoOrder: this.#topoOrder.get(extId) ?? 0,
        })),
        winner: winner?.extId ?? null,
        resolvedBy,
        message: pinHonored
          ? `${names} all replace "${surface}"; [ui.tokens] picks ${winner?.extId ?? "Falq's own"}.`
          : `${names} all replace "${surface}"; ${winner?.extId} wins by ${resolvedBy}. Set "${surface}" under [ui.tokens] to choose.`,
      });
    }
    for (const [surface, extId] of Object.entries(this.#pins)) {
      if (extId === BUILTIN_PIN || usedPins.has(surface)) continue;
      const separator = surface.indexOf(":");
      diagnostics.push({
        kind: "pin-unresolved",
        severity: "warning",
        tokenId: separator < 0 ? surface : surface.slice(0, separator),
        key: separator < 0 ? "" : surface.slice(separator + 1),
        candidates: [],
        winner: null,
        resolvedBy: "user-pin",
        message: `[ui.tokens] pins "${surface}" to "${extId}", which does not replace it.`,
      });
    }
    return diagnostics.toSorted(
      (a, b) => compareText(a.tokenId, b.tokenId) || compareText(a.key, b.key),
    );
  }

  /** Everything the Surface Inspector shows. The same object until the registry changes. */
  readonly inspect = (): RegistryInspection => (this.#inspection ??= this.#inspect());

  #inspect(): RegistryInspection {
    const surfaces = new Map<string, { tokenId: TokenId; key: string }>();
    const slotIds = new Set<SlotId>();
    for (const extension of this.#active()) {
      for (const { tokenId, key } of extension.layers) {
        surfaces.set(pinKey(tokenId, key), { tokenId, key });
      }
      for (const { slotId } of extension.slots) slotIds.add(slotId);
    }
    return {
      extensions: Array.from(this.#records.values(), ({ meta }) => ({
        ...meta,
        topoOrder: this.#topoOrder.get(meta.id) ?? meta.topoOrder,
        quarantine: this.#quarantined.get(meta.id) ?? null,
      })).toSorted((a, b) => this.#compareExtensions(a.id, b.id)),
      chains: Array.from(surfaces.values(), ({ tokenId, key }) =>
        this.resolveToken(getToken(tokenId) as Token, key),
      ).toSorted((a, b) => compareText(a.tokenId, b.tokenId) || compareText(a.key, b.key)),
      slots: Array.from(slotIds)
        .toSorted(compareText)
        .map((id) => ({ slotId: id, entries: this.resolveSlot(getSlot(id) as Slot) })),
      routes: this.getRoutes(),
      conflicts: this.getTokenConflicts(),
      pins: this.#pins,
    };
  }
}

export interface RegistryInspection {
  readonly extensions: readonly (ExtensionMeta & {
    readonly quarantine: QuarantineRecord | null;
  })[];
  readonly chains: readonly TokenChain[];
  readonly slots: readonly { readonly slotId: SlotId; readonly entries: readonly SlotEntry[] }[];
  readonly routes: readonly PluginRoute[];
  readonly conflicts: readonly TokenConflictDiagnostic[];
  readonly pins: Readonly<Record<string, string>>;
}

function sameIds(
  a: readonly { readonly id: string }[],
  b: readonly { readonly id: string }[],
): boolean {
  return a.length === b.length && a.every((item, index) => item.id === b[index]?.id);
}

export interface TopoNode {
  readonly id: string;
  /** Extension ids, or names other extensions list under `provides`. */
  readonly requires?: readonly string[];
  readonly provides?: readonly string[];
}

export interface TopoResult {
  readonly order: ReadonlyMap<string, number>;
  readonly missing: readonly { readonly extId: string; readonly requires: string }[];
  /** Extensions in, or behind, a dependency cycle. They still get a place, after all others. */
  readonly cyclic: readonly string[];
}

/** Dependencies first, and by id among equals, so the order never depends on load order. */
export function computeTopoOrder(nodes: readonly TopoNode[]): TopoResult {
  const sorted = nodes.toSorted((a, b) => compareText(a.id, b.id));
  const providers = new Map<string, string>();
  for (const node of sorted) {
    for (const name of node.provides ?? []) if (!providers.has(name)) providers.set(name, node.id);
  }
  for (const node of sorted) providers.set(node.id, node.id);

  const missing: { extId: string; requires: string }[] = [];
  const pending = new Map<string, Set<string>>();
  for (const node of sorted) {
    const dependencies = new Set<string>();
    for (const name of node.requires ?? []) {
      const provider = providers.get(name);
      if (provider === undefined) missing.push({ extId: node.id, requires: name });
      else if (provider !== node.id) dependencies.add(provider);
    }
    pending.set(node.id, dependencies);
  }
  const order = new Map<string, number>();
  for (;;) {
    // Ids are inserted sorted, so the first one ready is the smallest.
    const ready = Array.from(pending).find(([, dependencies]) =>
      Array.from(dependencies).every((dependency) => order.has(dependency)),
    );
    if (!ready) break;
    order.set(ready[0], order.size);
    pending.delete(ready[0]);
  }
  const cyclic = Array.from(pending.keys());
  for (const id of cyclic) order.set(id, order.size);
  return { order, missing, cyclic };
}

/** The key a file's viewer is looked up by: its extension, lower-case and without the dot. */
export function fileViewerKey(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? WILDCARD_KEY : name.slice(dot + 1).toLowerCase() || WILDCARD_KEY;
}
