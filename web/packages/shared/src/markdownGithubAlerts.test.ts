import { describe, expect, it } from "vite-plus/test";

import { parseMarkdownLite, type LiteContent, type LiteNode } from "./markdownLiteAst.ts";

function collectNodes(node: LiteNode, out: LiteNode[] = []): LiteNode[] {
  out.push(node);
  if ("children" in node) {
    for (const child of node.children) collectNodes(child, out);
  }
  return out;
}

function nodeText(node: LiteNode): string {
  if ("value" in node) return node.value;
  if ("children" in node) return node.children.map(nodeText).join("");
  return "";
}

function findAlerts(markdown: string): Array<{ alert: string | undefined; text: string; node: LiteContent }> {
  const tree = parseMarkdownLite(markdown);
  return collectNodes(tree)
    .filter((node): node is Extract<LiteContent, { type: "blockquote" }> => node.type === "blockquote")
    .map((bq) => ({
      alert: bq.data?.hProperties?.dataAlert as string | undefined,
      text: nodeText(bq),
      node: bq,
    }));
}

describe("remarkGithubAlerts", () => {
  it("keeps content that follows a marker-only paragraph", () => {
    const [bq] = findAlerts("> [!WARNING]\n>\n> ### A heading\n>\n> And a paragraph.");

    expect(bq?.alert).toBe("warning");
    expect(bq?.text).not.toContain("[!WARNING]");
    expect(bq?.text).toContain("A heading");
    expect(bq?.text).toContain("And a paragraph.");
  });

  it("tags a quote whose next line opens with an inline node rather than text", () => {
    const [bq] = findAlerts("> [!NOTE]\n> **Medium Risk** Changes live transcript routing.");

    expect(bq?.alert).toBe("note");
    expect(bq?.text).not.toContain("[!NOTE]");
    expect(collectNodes(bq!.node).some((n) => n.type === "strong" && nodeText(n) === "Medium Risk")).toBe(true);
    expect(bq?.text).toContain("Changes live transcript routing.");
  });

  it("tags an alert whose marker line ends with a hard break", () => {
    const [bq] = findAlerts("> [!NOTE]  \n> Trailing spaces.");

    expect(bq?.alert).toBe("note");
    expect(bq?.text).not.toContain("[!NOTE]");
    expect(collectNodes(bq!.node).some((n) => n.type === "break")).toBe(false);
  });

  it("leaves escaped markers literal and still tags an ordinary alert", () => {
    for (const markdown of [
      "> \\[!WARNING\\]\n> Body text.",
      "> &#91;!WARNING&#93;\n> Body text.",
    ]) {
      const [bq] = findAlerts(markdown);

      expect(bq?.alert).toBeUndefined();
      expect(bq?.text).toContain("[!WARNING]");
    }
    expect(findAlerts("> [!CAUTION]\n> Body text.")[0]?.alert).toBe("caution");
    expect(
      findAlerts("- ```md\n  > \\[!WARNING\\]\n  ```\n\n> [!WARNING]\n> Real").some(
        (bq) => bq.alert === "warning",
      ),
    ).toBe(true);
    expect(
      findAlerts("- > ordinary\n- > &#91;!WARNING&#93;\n  > Literal").some(
        (bq) => bq.alert !== undefined,
      ),
    ).toBe(false);
  });

  it("tags alerts nested in lists and quotes", () => {
    expect(findAlerts("- item\n\n  > [!TIP]\n  > In a list.")[0]?.alert).toBe("tip");
    expect(
      findAlerts("> outer\n>\n> > [!NOTE]\n> > Nested.").some((bq) => bq.alert === "note"),
    ).toBe(true);
  });
});
