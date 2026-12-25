/**
 * Surfaces only Falq itself draws. They are not tokens, slots, modals or routes, and an extension
 * that tries to wrap, replace or fill one is refused.
 */
export const SEALED_SURFACES = [
  "security.approval",
  "security.secret",
  "security.trust",
  "security.permission",
  "security.safe_bar",
] as const;

export type SealedSurface = (typeof SEALED_SURFACES)[number];

/** The whole `security.*` namespace is sealed, so a surface added later is covered too. */
export function isSealedSurface(id: string): boolean {
  return /^\s*security(?:\s*[.:/]|\s*$)/i.test(id.normalize("NFKC"));
}

export class SealedSurfaceError extends Error {
  override readonly name: string = "SealedSurfaceError";
  readonly surface: string;
  readonly extId: string;

  constructor(surface: string, extId: string) {
    super(`"${surface}" is a sealed security surface; extension "${extId}" cannot change it.`);
    this.surface = surface;
    this.extId = extId;
  }
}

/** `core:*` command ids belong to Falq. */
export function isReservedCommandId(id: string): boolean {
  return /^\s*core\s*(?::|$)/i.test(id.normalize("NFKC"));
}

export class ReservedCommandError extends Error {
  override readonly name: string = "ReservedCommandError";
  readonly commandId: string;

  constructor(commandId: string, extId: string) {
    super(`"${commandId}" is reserved: extension "${extId}" cannot use the "core:" namespace.`);
    this.commandId = commandId;
  }
}

/** What `[caps]` in `extension.toml` can grant. Anything not granted is denied. */
export type ExtensionCapability =
  | "kv"
  | "hooks"
  | "commands"
  | "vault"
  | "http"
  | "ui_slots"
  | "ui_replace";

export class CapabilityDeniedError extends Error {
  override readonly name: string = "CapabilityDeniedError";
  readonly capability: ExtensionCapability;

  constructor(capability: ExtensionCapability, extId: string, action: string) {
    super(`Extension "${extId}" needs "${capability} = true" under [caps] to ${action}.`);
    this.capability = capability;
  }
}
