import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveModelPickerSelectedModel,
  stripModelHarnessPrefix,
} from "./ProviderModelPicker.logic";

describe("ProviderModelPicker.logic", () => {
  it("strips harness prefixes generically", () => {
    expect(stripModelHarnessPrefix("claude/claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
    expect(stripModelHarnessPrefix("antigravity/gemini-neon")).toBe("gemini-neon");
    expect(stripModelHarnessPrefix("codex/gpt-5.4")).toBe("gpt-5.4");
    expect(stripModelHarnessPrefix("opencode/claude-4")).toBe("claude-4");
    expect(stripModelHarnessPrefix("pi/sonnet")).toBe("sonnet");
    expect(stripModelHarnessPrefix("claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
  });

  it.each<[string, string, string, string]>([
    ["claudeAgent", "claude/claude-sonnet-4-6", "claude-sonnet-4-6", "Claude Sonnet 4.6"],
    ["claudeAgent", "claude-sonnet-4-6", "claude/claude-sonnet-4-6", "Claude Sonnet 4.6"],
    ["codex", "codex/gpt-5.4", "gpt-5.4", "GPT-5.4"],
    ["antigravity", "antigravity/gemini-neon", "gemini-neon", "Gemini Neon"],
    ["opencode", "opencode/o3", "o3", "o3"],
    ["pi", "pi/claude-opus", "claude-opus", "Claude Opus"],
  ])(
    "matches %s model %s against catalog slug %s generically",
    (driverKind, storedModel, catalogSlug, displayName) => {
      const resolved = resolveModelPickerSelectedModel({
        driverKind: ProviderDriverKind.make(driverKind),
        model: storedModel,
        options: [
          { slug: "default", name: "Default", isDefault: true },
          { slug: catalogSlug, name: displayName },
        ],
      });
      expect(resolved).toEqual({ slug: catalogSlug, name: displayName });
    },
  );

  it("falls back to the provider default option when model is empty or default without an explicit default row", () => {
    const resolved = resolveModelPickerSelectedModel({
      driverKind: ProviderDriverKind.make("claudeAgent"),
      model: "",
      options: [
        { slug: "claude/haiku", name: "Haiku" },
        { slug: "claude/sonnet", name: "Sonnet", isDefault: true },
      ],
    });
    expect(resolved?.slug).toBe("claude/sonnet");
  });
});
