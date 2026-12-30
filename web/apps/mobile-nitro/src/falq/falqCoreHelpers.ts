import {
  createFalqCoreHelpers,
  type FalqCoreCallResult,
  type FalqCoreTrapInfo,
  type TerminalCell,
} from "@falq/client-runtime/plugins";
import { diffWithBlood, getFalqCoreNative, highlightWithBlood, renderVtWithBlood } from "app-falqcore";

export type { FalqCoreCallResult, FalqCoreTrapInfo, TerminalCell };

export const {
  inspectFalqCoreTrap,
  callFalqCoreSafe,
  buildWsResumeUrl,
  renderMarkdownHtml,
  renderMermaidSvg,
  highlightCodeJson,
  computeUnifiedDiff,
  renderTerminalSnapshot,
  renderTerminalCells,
} = createFalqCoreHelpers({
  getNative: getFalqCoreNative,
  highlightWithBlood,
  diffWithBlood,
  renderVtWithBlood,
});
