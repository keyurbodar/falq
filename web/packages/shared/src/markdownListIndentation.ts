/**
 * Indented code in an item starts five columns past the marker, so its tabs reach tab stops
 * measured from there. Expands the leading tabs up to the first line's content as the source
 * columns place them, since the recovered text is measured again from column zero.
 */
export function expandIndentedCodeTabs(value: string, source: string, start: number): string {
  if (!value.includes("\t")) return value;
  const columns = (text: string, col = 0) => {
    for (const c of text) col += c === "\t" ? 4 - (col % 4) : 1;
    return col;
  };
  const marker = /^([-*+]|\d{1,9}[.)])/.exec(source.slice(start))?.[0];
  if (marker === undefined) return value;
  let lineStart = start;
  while (lineStart > 0 && source[lineStart - 1] !== "\n" && source[lineStart - 1] !== "\r") {
    lineStart--;
  }
  const prefix = source.slice(lineStart, start);
  const base = columns(prefix + marker) + 5;
  const end = columns(/^[\t ]*/.exec(value)![0], base);
  // Not the `m` flag: its `^` also matches after U+2028/U+2029, which Markdown treats as text.
  return value.replace(/(?<=^|[\r\n])[\t ]+/g, (indent) => {
    let col = base;
    let at = 0;
    while (at < indent.length && col < end) col += indent[at++] === "\t" ? 4 - (col % 4) : 1;
    return " ".repeat(col - base) + indent.slice(at);
  });
}
