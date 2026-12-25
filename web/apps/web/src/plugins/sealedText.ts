import { approvalTextParts } from "@t3tools/client-runtime/state/thread-requests";
import type { useGT } from "gt-react";

/**
 * What is being decided on, as one string: characters a screen would not draw are written by name,
 * and text too long to read is its beginning and its end.
 */
export function drawnText(text: string, gt: ReturnType<typeof useGT>): string {
  const { parts, tail, hiddenLength } = approvalTextParts(text);
  const head = parts.map((part) => part.text).join("");
  if (hiddenLength === 0) return head;
  const end = tail.map((part) => part.text).join("");
  return `${head}\n${gt`… ${{ count: hiddenLength }} characters are not shown. The text ends with:`}\n${end}`;
}
