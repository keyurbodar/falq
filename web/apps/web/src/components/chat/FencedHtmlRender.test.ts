import { describe, expect, it, vi } from "vite-plus/test";

import { buildFencedHtmlRenderBlobUrl, isFencedHtmlRenderLanguage } from "./FencedHtmlRender";

describe("FencedHtmlRender helpers", () => {
  it("recognizes html-preview, html-render, and widget fences without taking html-widget", () => {
    expect(isFencedHtmlRenderLanguage("html-preview")).toBe(true);
    expect(isFencedHtmlRenderLanguage("html-render")).toBe(true);
    expect(isFencedHtmlRenderLanguage("widget")).toBe(true);
    expect(isFencedHtmlRenderLanguage("HTML-PREVIEW")).toBe(true);
    expect(isFencedHtmlRenderLanguage("html-widget")).toBe(false);
    expect(isFencedHtmlRenderLanguage("html")).toBe(false);
  });

  it("injects the T3 HtmlRender bootstrap into a text/html Blob URL", async () => {
    let capturedBlob: Blob | null = null;
    const spy = vi.spyOn(URL, "createObjectURL").mockImplementation((obj) => {
      capturedBlob = obj as Blob;
      return "blob:fenced-test";
    });
    try {
      const url = buildFencedHtmlRenderBlobUrl("<h1>Chart</h1><script>console.log(1)</script>");
      expect(url).toBe("blob:fenced-test");
      expect(capturedBlob).not.toBeNull();
      expect(capturedBlob!.type).toContain("text/html");
      const text = await capturedBlob!.text();
      expect(text).toContain("<h1>Chart</h1>");
      expect(text).toContain('id="t3-theme"');
    } finally {
      spy.mockRestore();
    }
  });
});
