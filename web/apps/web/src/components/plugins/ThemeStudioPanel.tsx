import { type FalqClient, makeFalqClient, type ThemeDeriveInput } from "@falq/client-runtime/falq";
import { deriveWcagThemePreview } from "@falq/client-runtime/plugins";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { CheckCircle2Icon, AlertTriangleIcon, PaletteIcon, RotateCcwIcon, SparklesIcon } from "lucide-react";
import { useCallback, useMemo, useState } from "react";

import { resolveFalqEnvironmentTarget } from "~/state/falqClient";

export interface ThemeStudioPanelProps {
  readonly environmentId?: EnvironmentId | null;
  readonly client?: FalqClient;
  readonly initialSurface?: string;
  readonly initialAccent?: string;
  readonly initialMode?: "dark" | "light";
  readonly onApplied?: (result: Record<string, unknown>) => void;
  readonly className?: string;
}

const PRESETS = [
  { name: "Midnight Blue", surface: "#0f172a", accent: "#38bdf8", mode: "dark" as const },
  { name: "Obsidian Violet", surface: "#14121d", accent: "#a78bfa", mode: "dark" as const },
  { name: "Forest Slate", surface: "#111916", accent: "#34d399", mode: "dark" as const },
  { name: "Paper Cobalt", surface: "#f1f5f9", accent: "#1d4ed8", mode: "light" as const },
  { name: "Warm Sand", surface: "#f5f2eb", accent: "#b45309", mode: "light" as const },
] as const;

export function ThemeStudioPanel({
  environmentId,
  client: injectedClient,
  initialSurface = "#0f172a",
  initialAccent = "#38bdf8",
  initialMode = "dark",
  onApplied,
  className = "",
}: ThemeStudioPanelProps) {
  const [name, setName] = useState("Custom Studio Theme");
  const [surface, setSurface] = useState(initialSurface);
  const [accent, setAccent] = useState(initialAccent);
  const [surfaceAlt, setSurfaceAlt] = useState("");
  const [mode, setMode] = useState<"dark" | "light">(initialMode);
  const [fontFamily, setFontFamily] = useState("Inter, system-ui, sans-serif");
  const [monoFontFamily, setMonoFontFamily] = useState("JetBrains Mono, ui-monospace, monospace");
  const [radius, setRadius] = useState(8);
  const [density, setDensity] = useState<"compact" | "comfortable" | "spacious">("comfortable");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [tokenOverridesText, setTokenOverridesText] = useState("");
  const [ansiOverridesText, setAnsiOverridesText] = useState("");
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const preview = useMemo(
    () => deriveWcagThemePreview(surface, accent, mode, surfaceAlt.trim() || undefined),
    [surface, accent, mode, surfaceAlt],
  );

  const parseKeyValueOverrides = (raw: string): Record<string, string> | undefined => {
    const out: Record<string, string> = {};
    let count = 0;
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const idx = trimmed.indexOf("=");
      if (idx <= 0) continue;
      const k = trimmed.slice(0, idx).trim();
      const v = trimmed.slice(idx + 1).trim();
      if (k && v) {
        out[k] = v;
        count += 1;
      }
    }
    return count > 0 ? out : undefined;
  };

  const handleSaveAndApply = useCallback(async () => {
    setSaving(true);
    setError(null);
    setStatusMessage(null);
    try {
      const client =
        injectedClient ??
        (await (async () => {
          const target = await resolveFalqEnvironmentTarget(environmentId);
          return target ? makeFalqClient(target) : null;
        })());
      if (!client) {
        setError("No active Falq server connection.");
        return;
      }
      const overrides = parseKeyValueOverrides(tokenOverridesText);
      const ansiOverrides = parseKeyValueOverrides(ansiOverridesText);
      const payload: ThemeDeriveInput = {
        name: name.trim() || "Custom Studio Theme",
        surface,
        accent,
        ...(surfaceAlt.trim() ? { surface_alt: surfaceAlt.trim() } : {}),
        mode,
        ...(fontFamily.trim() ? { font_family: fontFamily.trim() } : {}),
        ...(monoFontFamily.trim() ? { mono_font_family: monoFontFamily.trim() } : {}),
        radius,
        density,
        ...(overrides ? { overrides } : {}),
        ...(ansiOverrides ? { ansi_overrides: ansiOverrides } : {}),
        apply: true,
      };
      const result = await Effect.runPromise(client.themeDerive({ ...payload }));
      setStatusMessage("Theme derived and applied to Web + Android.");
      onApplied?.(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to derive and apply theme.");
    } finally {
      setSaving(false);
    }
  }, [
    injectedClient,
    environmentId,
    name,
    surface,
    accent,
    surfaceAlt,
    mode,
    fontFamily,
    monoFontFamily,
    radius,
    density,
    tokenOverridesText,
    ansiOverridesText,
    onApplied,
  ]);

  const { palette, contrast } = preview;

  return (
    <div className={`flex flex-col gap-4 ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <PaletteIcon className="h-4 w-4 text-primary" />
          <div>
            <h3 className="text-sm font-semibold text-foreground">Theme Studio (2-Seed WCAG 4.5:1)</h3>
            <p className="text-xs text-muted-foreground">
              Pick surface + accent seeds to derive a WCAG AA palette across Web and Android.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
              contrast.aaPassed
                ? "bg-emerald-500/15 text-emerald-400"
                : "bg-amber-500/15 text-amber-400"
            }`}
          >
            {contrast.aaPassed ? (
              <CheckCircle2Icon className="h-3.5 w-3.5" />
            ) : (
              <AlertTriangleIcon className="h-3.5 w-3.5" />
            )}
            {contrast.aaPassed ? "AA >= 4.5:1 Pass" : "Check Contrast"}
          </span>
        </div>
      </div>

      {/* Quick Presets */}
      <div className="flex flex-wrap items-center gap-1.5">
        {PRESETS.map((preset) => (
          <button
            key={preset.name}
            type="button"
            onClick={() => {
              setSurface(preset.surface);
              setAccent(preset.accent);
              setMode(preset.mode);
              setSurfaceAlt("");
            }}
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 text-[11px] text-foreground hover:bg-muted"
          >
            <span
              className="h-2.5 w-2.5 rounded-full border border-white/20"
              style={{ backgroundColor: preset.surface }}
            />
            <span
              className="h-2.5 w-2.5 rounded-full"
              style={{ backgroundColor: preset.accent }}
            />
            <span>{preset.name}</span>
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Controls Column */}
        <div className="flex flex-col gap-3 rounded-lg border border-border bg-card/50 p-3">
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Theme Name</span>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Mode</span>
              <select
                value={mode}
                onChange={(e) => setMode(e.target.value === "light" ? "light" : "dark")}
                className="rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
              >
                <option value="dark">Dark</option>
                <option value="light">Light</option>
              </select>
            </label>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Surface</span>
              <div className="flex items-center gap-1.5 rounded border border-border bg-background px-1.5 py-1">
                <input
                  type="color"
                  value={surface}
                  onChange={(e) => setSurface(e.target.value)}
                  className="h-5 w-6 cursor-pointer border-0 bg-transparent p-0"
                />
                <input
                  type="text"
                  value={surface}
                  onChange={(e) => setSurface(e.target.value)}
                  className="w-full bg-transparent font-mono text-[11px] text-foreground outline-none"
                />
              </div>
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Accent</span>
              <div className="flex items-center gap-1.5 rounded border border-border bg-background px-1.5 py-1">
                <input
                  type="color"
                  value={accent}
                  onChange={(e) => setAccent(e.target.value)}
                  className="h-5 w-6 cursor-pointer border-0 bg-transparent p-0"
                />
                <input
                  type="text"
                  value={accent}
                  onChange={(e) => setAccent(e.target.value)}
                  className="w-full bg-transparent font-mono text-[11px] text-foreground outline-none"
                />
              </div>
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Surface Alt (opt)</span>
              <input
                type="text"
                value={surfaceAlt}
                onChange={(e) => setSurfaceAlt(e.target.value)}
                placeholder="auto"
                className="rounded border border-border bg-background px-2 py-1 font-mono text-[11px] text-foreground"
              />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">UI Font Family</span>
              <input
                type="text"
                value={fontFamily}
                onChange={(e) => setFontFamily(e.target.value)}
                className="rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Mono Font Family</span>
              <input
                type="text"
                value={monoFontFamily}
                onChange={(e) => setMonoFontFamily(e.target.value)}
                className="rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
              />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Radius ({radius}px)</span>
              <input
                type="range"
                min={0}
                max={20}
                value={radius}
                onChange={(e) => setRadius(Number(e.target.value))}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Density</span>
              <select
                value={density}
                onChange={(e) =>
                  setDensity(e.target.value as "compact" | "comfortable" | "spacious")
                }
                className="rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
              >
                <option value="compact">Compact</option>
                <option value="comfortable">Comfortable</option>
                <option value="spacious">Spacious</option>
              </select>
            </label>
          </div>

          <button
            type="button"
            onClick={() => setShowAdvanced((s) => !s)}
            className="self-start text-[11px] font-medium text-primary hover:underline"
          >
            {showAdvanced ? "Hide Advanced Token & ANSI Overrides" : "Show Advanced Token & ANSI Overrides"}
          </button>

          {showAdvanced && (
            <div className="grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-1 text-xs">
                <span className="text-muted-foreground">Token Overrides (key=hex)</span>
                <textarea
                  rows={3}
                  value={tokenOverridesText}
                  onChange={(e) => setTokenOverridesText(e.target.value)}
                  placeholder={"border=#334155\nsuccess=#22c55e"}
                  className="rounded border border-border bg-background p-1.5 font-mono text-[11px] text-foreground"
                />
              </label>
              <label className="flex flex-col gap-1 text-xs">
                <span className="text-muted-foreground">ANSI Overrides (ansi0=hex)</span>
                <textarea
                  rows={3}
                  value={ansiOverridesText}
                  onChange={(e) => setAnsiOverridesText(e.target.value)}
                  placeholder={"ansi1=#ef4444\nansi2=#22c55e"}
                  className="rounded border border-border bg-background p-1.5 font-mono text-[11px] text-foreground"
                />
              </label>
            </div>
          )}
        </div>

        {/* Live WCAG Readout & Mini Preview */}
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              { label: "Text", ratio: contrast.textOnSurface },
              { label: "Muted", ratio: contrast.mutedOnSurface },
              { label: "Accent", ratio: contrast.accentOnSurface },
              { label: "On Accent", ratio: contrast.accentFgOnAccent },
            ].map((item) => (
              <div
                key={item.label}
                className="rounded-md border border-border bg-card px-2.5 py-2 text-center"
              >
                <div className="text-[10px] text-muted-foreground">{item.label}</div>
                <div
                  className={`font-mono text-xs font-semibold ${
                    item.ratio >= 4.5 ? "text-emerald-400" : "text-amber-400"
                  }`}
                >
                  {item.ratio.toFixed(2)}:1
                </div>
              </div>
            ))}
          </div>

          {/* Live Mini Preview */}
          <div
            className="flex flex-col gap-2.5 border p-3.5 shadow-sm"
            style={{
              backgroundColor: palette.screen,
              borderColor: palette.border,
              borderRadius: `${radius}px`,
              fontFamily,
              color: palette.text,
            }}
          >
            <div className="flex items-center justify-between">
              <div>
                <div className="text-xs font-semibold">{name || "Preview"}</div>
                <div className="text-[11px]" style={{ color: palette.muted }}>
                  Live derived tokens ({mode})
                </div>
              </div>
              <span
                className="px-2.5 py-1 text-[11px] font-medium"
                style={{
                  backgroundColor: palette.accent,
                  color: palette.accentFg,
                  borderRadius: `${Math.max(4, radius - 2)}px`,
                }}
              >
                Primary CTA
              </span>
            </div>
            <div
              className="border p-2.5 text-xs"
              style={{
                backgroundColor: palette.surface,
                borderColor: palette.border,
                borderRadius: `${Math.max(4, radius - 2)}px`,
              }}
            >
              <div className="mb-1.5 flex items-center gap-2 text-[11px]">
                <span style={{ color: palette.success }}>+18 added</span>
                <span style={{ color: palette.danger }}>-4 removed</span>
                <span style={{ color: palette.warning }}>1 warning</span>
              </div>
              <pre
                className="overflow-x-auto rounded px-2 py-1 text-[11px]"
                style={{
                  backgroundColor: palette.elevated,
                  fontFamily: monoFontFamily,
                }}
              >
                <div style={{ backgroundColor: palette.diffAdd }}>+ const theme = deriveWcag(surface, accent);</div>
                <div style={{ backgroundColor: palette.diffDel }}>- const theme = legacyHardcoded();</div>
              </pre>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setSurface(initialSurface);
                setAccent(initialAccent);
                setMode(initialMode);
                setSurfaceAlt("");
                setTokenOverridesText("");
                setAnsiOverridesText("");
              }}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs text-foreground hover:bg-muted"
            >
              <RotateCcwIcon className="h-3.5 w-3.5" />
              Reset
            </button>
            <button
              type="button"
              onClick={() => void handleSaveAndApply()}
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              <SparklesIcon className="h-3.5 w-3.5" />
              {saving ? "Applying..." : "Save & Apply to Web + Android"}
            </button>
          </div>

          {statusMessage && (
            <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-400">
              {statusMessage}
            </div>
          )}
          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
              {error}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
