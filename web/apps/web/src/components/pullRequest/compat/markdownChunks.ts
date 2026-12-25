export type FlowLineKind =
  | "code"
  | "code-end"
  | "indented-code"
  | "paragraph"
  | "inline-code"
  | "comment";

/**
 * Lightweight line classifier for PR body splitting: identifies fenced code block lines so
 * HTML tags inside code fences are not extracted as embedded media/details blocks.
 */
export function markdownFlowLineLookup(source: string): (line: number) => FlowLineKind | undefined {
  const lines = source.split(/\r?\n/);
  const kinds = new Map<number, FlowLineKind>();
  let fenceChar: string | null = null;
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.replace(/^[ ]{0,3}/, "");
    if (fenceChar === null) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        fenceChar = open[1]![0]!;
        fenceLen = open[1]!.length;
        kinds.set(i + 1, "code");
      }
    } else {
      const close = new RegExp(`^${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (close.test(trimmed)) {
        kinds.set(i + 1, "code-end");
        fenceChar = null;
        fenceLen = 0;
      } else {
        kinds.set(i + 1, "code");
      }
    }
  }
  return (line: number) => kinds.get(line);
}
