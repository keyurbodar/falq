import type {
  ServerProvider,
  ServerProviderCompatibilityAdvisory,
  ServerProviderVersionAdvisory,
} from "@t3tools/contracts/server";
import { type M, mSource, msg } from "gt-i18n";

import { getProviderVersionLabel } from "./providerStatus.ts";

const COMPATIBILITY_TITLES = {
  graceful: msg("Limited support"),
  unsupported: msg("Unsupported version"),
  broken: msg("Known broken version"),
} as const;

export interface ProviderVersionAdvisory {
  readonly title: string;
  readonly detail: string;
  /** Updates it by hand, where T3 Code knows the command. */
  readonly updateCommand: string | null;
  readonly emphasis: "normal" | "strong";
  /** The version T3 Code recommends when the latest isn't the one to install. */
  readonly targetVersion: string | null;
}

export function getProviderVersionAdvisoryPresentation(
  advisory: ServerProviderVersionAdvisory | undefined,
  compatibility?: ServerProviderCompatibilityAdvisory | undefined,
  showCompatibility = true,
  resolve: M = mSource,
): ProviderVersionAdvisory | null {
  const latestIsIncompatible =
    compatibility?.latestVersionStatus === "broken" ||
    compatibility?.latestVersionStatus === "unsupported";
  if (
    showCompatibility &&
    compatibility &&
    (compatibility.status === "graceful" ||
      compatibility.status === "unsupported" ||
      compatibility.status === "broken")
  ) {
    const targetVersion = compatibility.recommendedVersion;
    const recommendation = getProviderVersionLabel(targetVersion) ?? compatibility.recommendedRange;
    // Latest package versions cannot be updated into recommendations requiring another package.
    const isAlreadyLatest = advisory?.status === "current";
    return {
      title: resolve(COMPATIBILITY_TITLES[compatibility.status]),
      detail:
        compatibility.message ??
        (recommendation
          ? resolve(msg`Use ${{ version: recommendation }} for full support.`)
          : resolve(msg("Update for full support."))),
      updateCommand:
        targetVersion || latestIsIncompatible || isAlreadyLatest
          ? null
          : (advisory?.updateCommand ?? null),
      emphasis: compatibility.status === "graceful" ? "normal" : "strong",
      targetVersion,
    };
  }
  if (
    !advisory ||
    advisory.status === "current" ||
    advisory.status === "unknown" ||
    latestIsIncompatible
  ) {
    return null;
  }
  const versionLabel = getProviderVersionLabel(advisory.latestVersion);
  return {
    title: resolve(msg("Update available")),
    detail:
      advisory.message ??
      (versionLabel
        ? resolve(msg`Update available: install ${{ version: versionLabel }}.`)
        : resolve(msg("Update available: install the latest provider version."))),
    updateCommand: advisory.updateCommand,
    emphasis: "normal",
    targetVersion: null,
  };
}

// Only OpenCode reports an installed CLI apart from a running external server.
export function getProviderRestartNotice(
  provider: Pick<ServerProvider, "version" | "installedVersion" | "updateState">,
): string | null {
  return provider.updateState?.status === "succeeded" &&
    provider.installedVersion != null &&
    provider.version != null &&
    provider.installedVersion !== provider.version
    ? provider.updateState.message
    : null;
}

export function isProviderUpdateActive(provider: Pick<ServerProvider, "updateState">): boolean {
  return provider.updateState?.status === "queued" || provider.updateState?.status === "running";
}

/** Whether T3 Code can move the provider to its latest version itself. */
export const canUpdateProvider = (provider: ServerProvider): boolean =>
  provider.enabled &&
  provider.compatibilityAdvisory?.latestVersionStatus !== "broken" &&
  provider.compatibilityAdvisory?.latestVersionStatus !== "unsupported" &&
  provider.versionAdvisory?.status === "behind_latest" &&
  provider.versionAdvisory.canUpdate === true;

export interface ProviderVersionState {
  /** Null while there is nothing to say about the installed version. */
  readonly advisory: ProviderVersionAdvisory | null;
  readonly isReinstall: boolean;
  readonly isUpdating: boolean;
  readonly progress: string | null;
  /** Why the last update did not finish. */
  readonly problem: string | null;
  /** Said after an update that a running server has not picked up. */
  readonly restartNotice: string | null;
  /** Null when T3 Code can't change this install itself; the command may still be known. */
  readonly run: { readonly label: string; readonly targetVersion?: string } | null;
}
