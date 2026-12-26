import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  clearBloodMermaidCache,
  isBloodSupportedMermaid,
  loadBloodMermaid,
} from "./MermaidDiagram";

describe("Blood 0.0.23 server Mermaid primary renderer", () => {
  beforeEach(() => {
    clearBloodMermaidCache();
  });

  it("detects flowchart, graph, sequenceDiagram, stateDiagram(-v2), and pie as Blood-supported", () => {
    expect(isBloodSupportedMermaid("flowchart TD\n  A --> B")).toBe(true);
    expect(isBloodSupportedMermaid("%% comment\n\ngraph LR\n  A --> B")).toBe(true);
    expect(isBloodSupportedMermaid("sequenceDiagram\n  Alice->>Bob: Hi")).toBe(true);
    expect(isBloodSupportedMermaid("stateDiagram\n  [*] --> Ready")).toBe(true);
    expect(isBloodSupportedMermaid("stateDiagram-v2\n  [*] --> Ready")).toBe(true);
    expect(isBloodSupportedMermaid("pie title Pets\n  \"Dogs\" : 386")).toBe(true);
  });

  it("sends unsupported kinds and TeX math diagrams directly to lazy pele", () => {
    expect(isBloodSupportedMermaid("gantt\n  title A Gantt")).toBe(false);
    expect(isBloodSupportedMermaid("erDiagram\n  A ||--o{ B : has")).toBe(false);
    expect(isBloodSupportedMermaid("classDiagram\n  Animal <|-- Duck")).toBe(false);
    expect(isBloodSupportedMermaid("flowchart TD\n  A[$$x^2$$] --> B")).toBe(false);
  });

  it("caches Blood SVG responses in an in-memory LRU cache by theme and diagram text", async () => {
    const render = vi.fn(async () => "<svg><g/></svg>");
    const deps = {
      theme: "dark" as const,
      getHttpBaseUrl: () => "http://127.0.0.1:4312",
      getBearerToken: async () => "tok-123",
      render,
    };

    const first = await loadBloodMermaid("flowchart TD\n  A --> B", deps);
    const second = await loadBloodMermaid("flowchart TD\n  A --> B", deps);

    expect(first).toBe("<svg><g/></svg>");
    expect(second).toBe("<svg><g/></svg>");
    expect(render).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledWith("flowchart TD\n  A --> B", {
      httpBaseUrl: "http://127.0.0.1:4312",
      token: "tok-123",
      theme: "dark",
    });
  });

  it("falls back cleanly (returns null) when Blood throws 422/404 or is unavailable", async () => {
    const render = vi.fn(async () => {
      throw new Error("HTTP 422");
    });
    const result = await loadBloodMermaid("flowchart TD\n  broken ==>", {
      getHttpBaseUrl: () => "http://127.0.0.1:4312",
      getBearerToken: async () => null,
      render,
    });
    expect(result).toBeNull();
  });
});
