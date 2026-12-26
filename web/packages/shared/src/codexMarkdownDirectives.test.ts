import { describe, expect, it } from "vite-plus/test";

import { splitCodexArtifactTemplateMarkdown } from "./codexMarkdownDirectives.ts";
import { parseMarkdownLite, type LiteNode } from "./markdownLiteAst.ts";
import { resolveMarkdownFileLinkTarget } from "./markdownLinks.ts";

const FILE_CITATION = ':codex-file-citation{path="outputs/report.xlsx" purpose="output"}';
const ARTIFACT_TEMPLATE =
  '::artifact-template{skill_name="artifact-template-hello-world" skill_directory="/Users/test/.codex/skills/artifact-template-hello-world" display_name="Hello World" artifact_kind="document"}';

function parse(markdown: string): LiteNode {
  return parseMarkdownLite(markdown);
}

describe("codex directives", () => {
  it("resolves a sandbox drive citation written with backslashes", () => {
    const source = String.raw`:codex-file-citation{path="sandbox:C:\Users\test\report.md" line_range_start="7"}`;
    const root = parseMarkdownLite(source);
    const para = root.children[0];
    const link = para?.type === "paragraph" ? para.children[0] : undefined;
    expect(resolveMarkdownFileLinkTarget(link?.type === "link" ? link.url : undefined, "C:\\work")).toBe(
      "C:\\Users\\test\\report.md:7",
    );
  });

  it("renders a file citation as a link without changing its source position", () => {
    const markdown = `Created ${FILE_CITATION}.`;
    const root = parseMarkdownLite(markdown);
    const para = root.children[0];
    const link = para?.type === "paragraph" ? para.children[1] : undefined;

    expect(link).toMatchObject({
      type: "link",
      url: "outputs/report.xlsx",
      children: [{ type: "text", value: "report.xlsx" }],
      position: {
        start: { offset: markdown.indexOf(FILE_CITATION) },
        end: { offset: markdown.indexOf(FILE_CITATION) + FILE_CITATION.length },
      },
    });
  });

  it("renders an artifact template as semantic block metadata", () => {
    const root = parse(ARTIFACT_TEMPLATE);
    expect(root.type === "root" ? root.children[0] : undefined).toMatchObject({
      type: "paragraph",
      children: [],
      data: {
        hName: "div",
        hProperties: {
          dataCodexArtifactTemplate: "true",
          dataArtifactKind: "document",
          dataDisplayName: "Hello World",
          dataSkillName: "artifact-template-hello-world",
        },
      },
    });
  });

  it.each(["Meeting at 10:30"])("does not change unrelated colon syntax: %s", (markdown) => {
    const root = parseMarkdownLite(markdown);
    expect(root.children[0]).toMatchObject({
      type: "paragraph",
      children: [{ type: "text", value: markdown }],
    });
  });
});

describe("native Markdown adapters", () => {
  it("splits artifact cards from surrounding native Markdown", () => {
    expect(splitCodexArtifactTemplateMarkdown(`Before\n\n${ARTIFACT_TEMPLATE}\n\nAfter`)).toEqual([
      { kind: "markdown", markdown: "Before\n\n", sourceOffset: 0 },
      {
        kind: "artifact-template",
        sourceOffset: 8,
        template: {
          artifactKind: "document",
          displayName: "Hello World",
          skillDirectory: "/Users/test/.codex/skills/artifact-template-hello-world",
          skillName: "artifact-template-hello-world",
        },
      },
      {
        kind: "markdown",
        markdown: "\n\nAfter",
        sourceOffset: 8 + ARTIFACT_TEMPLATE.length,
      },
    ]);
  });
});
