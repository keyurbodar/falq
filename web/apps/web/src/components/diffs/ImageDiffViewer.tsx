import { Columns2Icon, LayersIcon, SlidersHorizontalIcon } from "lucide-react";
import { useState } from "react";

export type ImageDiffMode = "side-by-side" | "swipe" | "onion-skin";

export interface ImageDiffViewerProps {
  readonly beforeSrc: string;
  readonly afterSrc: string;
  readonly beforeLabel?: string;
  readonly afterLabel?: string;
  readonly alt?: string;
  readonly defaultMode?: ImageDiffMode;
  readonly className?: string;
}

export function ImageDiffViewer({
  beforeSrc,
  afterSrc,
  beforeLabel = "Before",
  afterLabel = "After",
  alt = "Image diff comparison",
  defaultMode = "side-by-side",
  className = "",
}: ImageDiffViewerProps) {
  const [mode, setMode] = useState<ImageDiffMode>(defaultMode);
  const [swipePercent, setSwipePercent] = useState(50);
  const [onionOpacity, setOnionOpacity] = useState(50);

  return (
    <div className={`flex flex-col gap-2 rounded-lg border border-border bg-card p-3 ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1 rounded-md border border-border bg-background p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setMode("side-by-side")}
            className={`inline-flex items-center gap-1 rounded px-2 py-1 transition-colors ${
              mode === "side-by-side"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Columns2Icon className="h-3.5 w-3.5" />
            Side-by-Side
          </button>
          <button
            type="button"
            onClick={() => setMode("swipe")}
            className={`inline-flex items-center gap-1 rounded px-2 py-1 transition-colors ${
              mode === "swipe"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <SlidersHorizontalIcon className="h-3.5 w-3.5" />
            Swipe Slider
          </button>
          <button
            type="button"
            onClick={() => setMode("onion-skin")}
            className={`inline-flex items-center gap-1 rounded px-2 py-1 transition-colors ${
              mode === "onion-skin"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <LayersIcon className="h-3.5 w-3.5" />
            Onion-Skin
          </button>
        </div>

        {mode === "swipe" && (
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>Split {swipePercent}%</span>
            <input
              type="range"
              min={0}
              max={100}
              value={swipePercent}
              onChange={(e) => setSwipePercent(Number(e.target.value))}
              className="w-28"
            />
          </label>
        )}

        {mode === "onion-skin" && (
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>After Opacity {onionOpacity}%</span>
            <input
              type="range"
              min={0}
              max={100}
              value={onionOpacity}
              onChange={(e) => setOnionOpacity(Number(e.target.value))}
              className="w-28"
            />
          </label>
        )}
      </div>

      {mode === "side-by-side" && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <figure className="flex flex-col gap-1">
            <figcaption className="text-[11px] font-medium text-muted-foreground">
              {beforeLabel}
            </figcaption>
            <div className="flex items-center justify-center overflow-hidden rounded border border-border bg-muted/30 p-2">
              <img src={beforeSrc} alt={`${alt} (${beforeLabel})`} className="max-h-96 object-contain" />
            </div>
          </figure>
          <figure className="flex flex-col gap-1">
            <figcaption className="text-[11px] font-medium text-muted-foreground">
              {afterLabel}
            </figcaption>
            <div className="flex items-center justify-center overflow-hidden rounded border border-border bg-muted/30 p-2">
              <img src={afterSrc} alt={`${alt} (${afterLabel})`} className="max-h-96 object-contain" />
            </div>
          </figure>
        </div>
      )}

      {mode === "swipe" && (
        <div className="relative mx-auto w-full max-w-2xl overflow-hidden rounded border border-border bg-muted/30 select-none">
          <img src={afterSrc} alt={`${alt} (${afterLabel})`} className="block w-full object-contain" />
          <div
            className="pointer-events-none absolute inset-0 overflow-hidden"
            style={{ clipPath: `inset(0 ${100 - swipePercent}% 0 0)` }}
          >
            <img src={beforeSrc} alt={`${alt} (${beforeLabel})`} className="block h-full w-full object-contain" />
          </div>
          <div
            className="pointer-events-none absolute inset-y-0 w-0.5 bg-primary shadow"
            style={{ left: `${swipePercent}%` }}
          />
          <span className="absolute left-2 top-2 rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white">
            {beforeLabel}
          </span>
          <span className="absolute right-2 top-2 rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white">
            {afterLabel}
          </span>
        </div>
      )}

      {mode === "onion-skin" && (
        <div className="relative mx-auto w-full max-w-2xl overflow-hidden rounded border border-border bg-muted/30">
          <img src={beforeSrc} alt={`${alt} (${beforeLabel})`} className="block w-full object-contain" />
          <img
            src={afterSrc}
            alt={`${alt} (${afterLabel})`}
            className="pointer-events-none absolute inset-0 h-full w-full object-contain"
            style={{ opacity: onionOpacity / 100 }}
          />
        </div>
      )}
    </div>
  );
}
