import {
  buildFalqPairLink as buildLinkKernel,
  type ParsedPairLink,
  parseFalqPairUri as parseUriKernel,
  type RedeemedFalqPairing,
  redeemFalqPairing as redeemKernel,
} from "@falq/client-runtime/plugins";
import {
  diffWithBlood,
  getFalqCoreNative,
  highlightWithBlood,
  liveHashScopeWithBlood,
  livePackSpliceWithBlood,
  livePluginTableIdWithBlood,
  liveReplicaApplyWithBlood,
  liveUnpackSpliceWithBlood,
  mirrorApplyCommitWithBlood,
  mirrorListRowsWithBlood,
  renderVtWithBlood,
} from "app-falqcore";

import { platformFetch } from "../platform/globals.ts";

export {
  buildWsResumeUrl,
  callFalqCoreSafe,
  computeUnifiedDiff,
  type FalqCoreCallResult,
  type FalqCoreTrapInfo,
  highlightCodeJson,
  inspectFalqCoreTrap,
  renderMarkdownHtml,
  renderMermaidSvg,
  renderTerminalCells,
  renderTerminalSnapshot,
  type TerminalCell,
} from "./falqCoreHelpers.ts";

export {
  diffWithBlood,
  getFalqCoreNative,
  highlightWithBlood,
  liveHashScopeWithBlood,
  livePackSpliceWithBlood,
  livePluginTableIdWithBlood,
  liveReplicaApplyWithBlood,
  liveUnpackSpliceWithBlood,
  mirrorApplyCommitWithBlood,
  mirrorListRowsWithBlood,
  type ParsedPairLink,
  type RedeemedFalqPairing,
  renderVtWithBlood,
};

const nativeParse = (normalized: string) => getFalqCoreNative()?.parsePairUri(normalized);

export function parseFalqPairUri(uri: string): ParsedPairLink | null {
  return parseUriKernel(uri, nativeParse);
}

export function buildFalqPairLink(host: string, token: string): ParsedPairLink | null {
  return buildLinkKernel(host, token, nativeParse);
}

export function redeemFalqPairing(
  link: ParsedPairLink,
  device: { readonly deviceId: string; readonly platform: "android" | "ios"; readonly label: string },
): Promise<RedeemedFalqPairing> {
  return redeemKernel(link, device, platformFetch);
}
