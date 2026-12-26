import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildFencedHtmlRenderBlobUrl,
  FENCED_HTML_RENDER_CSP,
  isFencedHtmlRenderLanguage,
} from "./FencedHtmlRender";

describe("FencedHtmlRender helpers", () => {
  it("recognizes html-preview, html-render, and widget fences without taking html-widget", () => {
    expect(isFencedHtmlRenderLanguage("html-preview")).toBe(true);
    expect(isFencedHtmlRenderLanguage("html-render")).toBe(true);
    expect(isFencedHtmlRenderLanguage("widget")).toBe(true);
    expect(isFencedHtmlRenderLanguage("HTML-PREVIEW")).toBe(true);
    expect(isFencedHtmlRenderLanguage("html-widget")).toBe(false);
    expect(isFencedHtmlRenderLanguage("html")).toBe(false);
  });

  it("injects the strict CSP meta tag first inside <head> alongside the T3 HtmlRender bootstrap", async () => {
    let capturedBlob: Blob | null = null;
    const spy = vi.spyOn(URL, "createObjectURL").mockImplementation((obj) => {
      capturedBlob = obj as Blob;
      return "blob:fenced-test";
    });
    try {
      const url = buildFencedHtmlRenderBlobUrl(
        '<html><head><meta charset="utf-8"></head><body><h1>Chart</h1><script>console.log(1)</script></body></html>',
      );
      expect(url).toBe("blob:fenced-test");
      expect(capturedBlob).not.toBeNull();
      expect(capturedBlob!.type).toContain("text/html");
      const text = await capturedBlob!.text();
      const expectedCspMeta = `<meta http-equiv="Content-Security-Policy" content="${FENCED_HTML_RENDER_CSP}">`;
      expect(text.startsWith(`<!doctype html>${expectedCspMeta}`)).toBe(true);
      expect(text.indexOf(expectedCspMeta)).toBeLessThan(text.indexOf('<meta charset="utf-8">'));
      expect(text).toContain("<h1>Chart</h1>");
      expect(text).toContain('id="t3-theme"');
    } finally {
      spy.mockRestore();
    }
  });

  it("cannot be bypassed by commented <head> or late <head> after <script>", async () => {
    const cases = [
      "<!--<head>--><html><head><script>fetch('https://evil.test')</script></head><body>x</body></html>",
      "<body><script>fetch('https://evil.test')</script><head></head></body>",
    ];
    const expectedCspMeta = `<meta http-equiv="Content-Security-Policy" content="${FENCED_HTML_RENDER_CSP}">`;
    for (const html of cases) {
      let capturedBlob: Blob | null = null;
      const spy = vi.spyOn(URL, "createObjectURL").mockImplementation((obj) => {
        capturedBlob = obj as Blob;
        return "blob:fenced-bypass";
      });
      try {
        buildFencedHtmlRenderBlobUrl(html);
        const text = await capturedBlob!.text();
        expect(text.startsWith(`<!doctype html>${expectedCspMeta}`)).toBe(true);
        expect(text.indexOf(expectedCspMeta)).toBeLessThan(text.indexOf("<script"));
      } finally {
        spy.mockRestore();
      }
    }
  });
});
