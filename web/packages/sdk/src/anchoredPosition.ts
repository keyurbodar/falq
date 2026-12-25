import { type CSSProperties, type RefObject, useLayoutEffect, useState } from "react";

export type AnchorSide = "top" | "bottom" | "left" | "right";
export type AnchorAlign = "start" | "center" | "end";

export interface AnchoredPositionOptions {
  readonly side?: AnchorSide;
  readonly align?: AnchorAlign;
  /** Gap between the anchor and the floating element, in pixels. */
  readonly offset?: number;
  /** Closest the floating element may come to the viewport's edge, in pixels. */
  readonly padding?: number;
}

export interface AnchorRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface AnchoredPosition {
  readonly x: number;
  readonly y: number;
  /** The side used, which is the opposite of the one asked for when only that has room. */
  readonly side: AnchorSide;
}

const OPPOSITE: Record<AnchorSide, AnchorSide> = {
  top: "bottom",
  bottom: "top",
  left: "right",
  right: "left",
};

/** Places `floating` beside `anchor`: flips to the roomier side, then slides to stay in view. */
export function computeAnchoredPosition(
  anchor: AnchorRect,
  floating: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
  options: AnchoredPositionOptions = {},
): AnchoredPosition {
  const { side: preferred = "bottom", align = "start", offset = 4, padding = 8 } = options;
  const room: Record<AnchorSide, number> = {
    top: anchor.y - offset - padding,
    bottom: viewport.height - (anchor.y + anchor.height) - offset - padding,
    left: anchor.x - offset - padding,
    right: viewport.width - (anchor.x + anchor.width) - offset - padding,
  };
  const vertical = preferred === "top" || preferred === "bottom";
  const needed = vertical ? floating.height : floating.width;
  const opposite = OPPOSITE[preferred];
  const side = room[preferred] < needed && room[opposite] > room[preferred] ? opposite : preferred;

  const alignOn = (start: number, size: number, own: number) =>
    align === "start" ? start : align === "end" ? start + size - own : start + (size - own) / 2;
  const clamp = (value: number, own: number, limit: number) =>
    Math.max(padding, Math.min(value, limit - padding - own));

  const x = vertical
    ? alignOn(anchor.x, anchor.width, floating.width)
    : side === "left"
      ? anchor.x - offset - floating.width
      : anchor.x + anchor.width + offset;
  const y = vertical
    ? side === "top"
      ? anchor.y - offset - floating.height
      : anchor.y + anchor.height + offset
    : alignOn(anchor.y, anchor.height, floating.height);
  return {
    x: clamp(x, floating.width, viewport.width),
    y: clamp(y, floating.height, viewport.height),
    side,
  };
}

/**
 * Keeps `floating` beside `anchor` while either resizes or anything scrolls. Spread the returned
 * style on the floating element; it is hidden until the first measurement.
 */
export function useAnchoredPosition(
  anchor: RefObject<Element | null>,
  floating: RefObject<HTMLElement | null>,
  { side, align, offset, padding }: AnchoredPositionOptions = {},
): { readonly style: CSSProperties; readonly side: AnchorSide } {
  const [position, setPosition] = useState<AnchoredPosition | null>(null);
  useLayoutEffect(() => {
    const anchorElement = anchor.current;
    const floatingElement = floating.current;
    const view = anchorElement?.ownerDocument.defaultView;
    if (!anchorElement || !floatingElement || !view) return;
    const update = () => {
      const next = computeAnchoredPosition(
        anchorElement.getBoundingClientRect(),
        { width: floatingElement.offsetWidth, height: floatingElement.offsetHeight },
        { width: view.innerWidth, height: view.innerHeight },
        {
          ...(side === undefined ? {} : { side }),
          ...(align === undefined ? {} : { align }),
          ...(offset === undefined ? {} : { offset }),
          ...(padding === undefined ? {} : { padding }),
        },
      );
      setPosition((current) =>
        current?.x === next.x && current.y === next.y && current.side === next.side
          ? current
          : next,
      );
    };
    update();
    const observer = new view.ResizeObserver(update);
    observer.observe(anchorElement);
    observer.observe(floatingElement);
    view.addEventListener("resize", update);
    view.addEventListener("scroll", update, { capture: true, passive: true });
    return () => {
      observer.disconnect();
      view.removeEventListener("resize", update);
      view.removeEventListener("scroll", update, { capture: true });
    };
  }, [anchor, floating, side, align, offset, padding]);

  return {
    style: {
      position: "fixed",
      left: 0,
      top: 0,
      transform: `translate(${position?.x ?? 0}px, ${position?.y ?? 0}px)`,
      visibility: position === null ? "hidden" : "visible",
    },
    side: position?.side ?? side ?? "bottom",
  };
}
