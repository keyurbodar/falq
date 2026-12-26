import { describe, expect, it } from "vite-plus/test";

import {
  contrastRatio,
  linearSrgbToOklab,
  okhslToSrgb,
  oklabToLinearSrgb,
  oklchToSrgb,
  parseCssColorToOklch,
  relativeLuminance,
  srgbToOkhsl,
  srgbToOklch,
} from "./colorMath.ts";

describe("colorMath", () => {
  it("converts known sRGB colors to OKLCH accurately", () => {
    const red = srgbToOklch({ r: 1, g: 0, b: 0 });
    expect(red.L).toBeCloseTo(0.62796, 4);
    expect(red.C).toBeCloseTo(0.25768, 4);
    expect(red.h).toBeCloseTo(29.234, 2);

    const white = srgbToOklch({ r: 1, g: 1, b: 1 });
    expect(white.L).toBeCloseTo(1, 5);
    expect(white.C).toBeCloseTo(0, 5);

    const black = srgbToOklch({ r: 0, g: 0, b: 0 });
    expect(black.L).toBeCloseTo(0, 5);
    expect(black.C).toBeCloseTo(0, 5);
  });

  it("round-trips linear sRGB <-> OKLab and sRGB <-> OKLCH", () => {
    const samples = [
      { r: 0.2, g: 0.5, b: 0.8 },
      { r: 0.9, g: 0.1, b: 0.4 },
      { r: 0.15, g: 0.85, b: 0.35 },
      { r: 0.5, g: 0.5, b: 0.5 },
    ];
    for (const s of samples) {
      const lab = linearSrgbToOklab(s.r, s.g, s.b);
      const backLin = oklabToLinearSrgb(lab.L, lab.a, lab.b);
      expect(backLin.r).toBeCloseTo(s.r, 5);
      expect(backLin.g).toBeCloseTo(s.g, 5);
      expect(backLin.b).toBeCloseTo(s.b, 5);

      const oklch = srgbToOklch(s);
      const backSrgb = oklchToSrgb(oklch);
      expect(backSrgb.r).toBeCloseTo(s.r, 4);
      expect(backSrgb.g).toBeCloseTo(s.g, 4);
      expect(backSrgb.b).toBeCloseTo(s.b, 4);
    }
  });

  it("round-trips sRGB <-> OKHSL accurately", () => {
    const samples = [
      { r: 1, g: 0, b: 0 },
      { r: 0.2, g: 0.6, b: 0.85 },
      { r: 0.4, g: 0.2, b: 0.6 },
      { r: 0.5, g: 0.5, b: 0.5 },
    ];
    for (const s of samples) {
      const hsl = srgbToOkhsl(s);
      const back = okhslToSrgb(hsl);
      expect(back.r).toBeCloseTo(s.r, 3);
      expect(back.g).toBeCloseTo(s.g, 3);
      expect(back.b).toBeCloseTo(s.b, 3);
    }
  });

  it("parses hex, rgb, rgba, hsl, oklch, oklab, okhsl, and named CSS colors", () => {
    expect(parseCssColorToOklch("#ff0000")).toMatchObject({
      L: expect.closeTo(0.62796, 4),
      C: expect.closeTo(0.25768, 4),
      h: expect.closeTo(29.234, 2),
      alpha: 1,
    });
    expect(parseCssColorToOklch("#f008")).toMatchObject({ alpha: expect.closeTo(0x88 / 255, 4) });
    expect(parseCssColorToOklch("rgb(255, 0, 0)")).toMatchObject({
      L: expect.closeTo(0.62796, 4),
      alpha: 1,
    });
    expect(parseCssColorToOklch("rgba(0, 0, 0, 0.5)")).toMatchObject({ L: 0, C: 0, alpha: 0.5 });
    expect(parseCssColorToOklch("hsl(0 100% 50% / 50%)")).toMatchObject({
      L: expect.closeTo(0.62796, 4),
      alpha: 0.5,
    });
    expect(parseCssColorToOklch("oklch(0.62 0.2 280 / none)")).toEqual({
      L: 0.62,
      C: 0.2,
      h: 280,
      alpha: 0,
    });
    expect(parseCssColorToOklch("okhsl(29.234 100% 56.81%)")).toMatchObject({
      L: expect.closeTo(0.628, 2),
      C: expect.closeTo(0.258, 2),
      h: expect.closeTo(29.234, 1),
    });
    expect(parseCssColorToOklch("rebeccapurple")).toMatchObject({
      L: expect.closeTo(0.44027, 4),
    });
    expect(parseCssColorToOklch("transparent")).toEqual({ L: 0, C: 0, h: 0, alpha: 0 });
  });

  it("rejects non-literal and malformed CSS colors", () => {
    for (const bad of ["", "var(--x)", "url(x)", "okhsl(1 2)", "red; color: blue", "oklch(nope)", "#12345"]) {
      expect(parseCssColorToOklch(bad)).toBeNull();
    }
  });

  it("computes WCAG relative luminance and contrast ratio", () => {
    expect(relativeLuminance({ r: 0, g: 0, b: 0 })).toBe(0);
    expect(relativeLuminance({ r: 1, g: 1, b: 1 })).toBe(1);
    expect(contrastRatio({ r: 1, g: 1, b: 1 }, { r: 0, g: 0, b: 0 })).toBeCloseTo(21, 5);
  });
});
