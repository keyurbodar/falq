import { ProviderDriverKind } from "@falq/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { retainedModelWhileProviderLocked } from "./ProviderModelPicker.logic";

describe("ProviderModelPicker.logic", () => {
  it("retains hidden model while provider is locked or disabled", () => {
    expect(
      retainedModelWhileProviderLocked(
        {
          driverKind: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
          isAvailable: true,
          models: [{ slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
        },
        "claude-sonnet-4-6",
      ),
    ).toEqual({ slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" });
  });

  it("returns undefined when provider is enabled and available", () => {
    expect(
      retainedModelWhileProviderLocked(
        {
          driverKind: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          isAvailable: true,
          models: [],
        },
        "claude-sonnet-4-6",
      ),
    ).toBeUndefined();
  });
});
