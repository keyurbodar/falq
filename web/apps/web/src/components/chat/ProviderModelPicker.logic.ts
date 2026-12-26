import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

import type { ModelEsque } from "./providerIconUtils";

/** Strips a leading `<harness>/` namespace prefix from a model slug when present. */
export function stripModelHarnessPrefix(slug: string): string {
  const trimmed = slug.trim();
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex === trimmed.length - 1) return trimmed;
  return trimmed.slice(slashIndex + 1);
}

export function resolveModelPickerSelectedModel(input: {
  driverKind: ProviderDriverKind | undefined;
  model: string;
  options: ReadonlyArray<ModelEsque>;
}) {
  const normalizedModel = input.model.trim();

  if (input.driverKind === "antigravity" && normalizedModel === ANTIGRAVITY_DEFAULT_MODEL) {
    const availableModels = input.options.filter(
      (option) => option.slug !== ANTIGRAVITY_DEFAULT_MODEL && !option.isUnavailable,
    );
    return (
      availableModels.find((option) => option.aliases?.includes(ANTIGRAVITY_DEFAULT_MODEL)) ??
      availableModels.find((option) => option.isDefault)
    );
  }

  // 1. Exact slug match.
  const exact = input.options.find((option) => option.slug === normalizedModel);
  if (exact) return exact;

  // 2. Alias match.
  const byAlias = input.options.find((option) => option.aliases?.includes(normalizedModel));
  if (byAlias) return byAlias;

  // 3. Unset/default model falls back to the provider's default option when present.
  if (normalizedModel === "" || normalizedModel === "default") {
    const availableModels = input.options.filter((option) => !option.isUnavailable);
    return availableModels.find((option) => option.isDefault) ?? availableModels[0];
  }

  // 4. Generic `<harness>/<raw>` <-> `<raw>` normalization across all providers.
  const targetRaw = stripModelHarnessPrefix(normalizedModel);
  const targetHasPrefix = normalizedModel.includes("/");
  const prefixNormalizedMatches = input.options.filter((option) => {
    const optionRaw = stripModelHarnessPrefix(option.slug);
    if (optionRaw !== targetRaw) return false;
    // Match when one side is prefixed and the other is raw, or when both normalize to the same raw id.
    return targetHasPrefix !== option.slug.includes("/") || optionRaw === targetRaw;
  });
  if (prefixNormalizedMatches.length > 0) {
    return (
      prefixNormalizedMatches.find((option) => !option.isUnavailable) ?? prefixNormalizedMatches[0]
    );
  }

  return undefined;
}

/** Keeps a hidden model visible while its provider is locked or turned off. */
export function retainedModelWhileProviderLocked(
  entry: {
    readonly driverKind: ProviderDriverKind;
    readonly enabled: boolean;
    readonly isAvailable: boolean;
    readonly models: ReadonlyArray<Pick<ModelEsque, "slug" | "name" | "shortName" | "subProvider">>;
  } | null,
  model: string,
): ModelEsque | undefined {
  if (!entry || (entry.enabled && entry.isAvailable) || !model) return undefined;
  if (entry.driverKind === "opencode" || entry.driverKind === "antigravity") return undefined;
  return (
    entry.models.find((candidate) => candidate.slug === model) ??
    entry.models.find(
      (candidate) => stripModelHarnessPrefix(candidate.slug) === stripModelHarnessPrefix(model),
    ) ?? { slug: model, name: model }
  );
}
