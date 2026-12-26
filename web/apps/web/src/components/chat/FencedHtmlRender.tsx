import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  HTML_RENDER_COLUMN_WIDTH,
  htmlRenderFitHeight,
  injectHtmlRenderBootstrap,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import { T, useGT } from "gt-react";
import { Maximize2Icon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { observeResize } from "~/lib/observeResize";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { HtmlRenderDialog } from "./HtmlRenderDialog";

const FENCED_HTML_RENDER_LANGUAGES = new Set(["html-preview", "html-render", "widget"]);
const DEFAULT_FENCED_HEIGHT = 280;
export const FENCED_HTML_RENDER_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";
const FENCED_HTML_RENDER_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${FENCED_HTML_RENDER_CSP}">`;

export function isFencedHtmlRenderLanguage(language: string): boolean {
  return FENCED_HTML_RENDER_LANGUAGES.has(language.trim().toLowerCase());
}

function injectFencedHtmlRenderCsp(bootstrapped: string): string {
  const headOpen = /<head(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(bootstrapped);
  if (headOpen) {
    const at = headOpen.index + headOpen[0].length;
    return bootstrapped.slice(0, at) + FENCED_HTML_RENDER_CSP_META + bootstrapped.slice(at);
  }
  return `${FENCED_HTML_RENDER_CSP_META}${bootstrapped}`;
}

export function buildFencedHtmlRenderBlobUrl(html: string): string {
  const bootstrapped = injectFencedHtmlRenderCsp(injectHtmlRenderBootstrap(html));
  const blob = new Blob([bootstrapped], { type: "text/html;charset=utf-8" });
  return URL.createObjectURL(blob);
}

export function FencedHtmlRender(props: {
  readonly html: string;
  readonly title: string;
  readonly threadRef?: ScopedThreadRef | undefined;
}) {
  const gt = useGT();
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const observeBox = (box: HTMLDivElement) => {
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
  };
  const [contentHeight, setContentHeight] = useState<number>();
  const [expanded, setExpanded] = useState(false);

  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates and revokes the Blob URL inside effect lifecycle so discarded renders never leak Blob URLs
  useEffect(() => {
    const url = buildFencedHtmlRenderBlobUrl(props.html);
    setBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [props.html]);

  const reference = useMemo<HtmlRenderReference>(
    () => ({
      attachmentId: "fenced-html-render",
      title: props.title,
      height: DEFAULT_FENCED_HEIGHT,
    }),
    [props.title],
  );
  const height = htmlRenderFitHeight(reference, width, contentHeight);

  return (
    <div ref={observeBox} className="group/html-render relative my-2" style={{ height }}>
      {blobUrl !== null ? (
        <HtmlRenderDocument
          key={blobUrl}
          src={blobUrl}
          title={props.title}
          threadRef={props.threadRef}
          className="block size-full"
          containScroll
          awaitingHeight={contentHeight === undefined}
          onContentHeight={(displayHeight) => setContentHeight(displayHeight)}
        />
      ) : null}
      <div className="absolute end-2 top-2 flex gap-1 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/html-render:opacity-100 pointer-coarse:opacity-100">
        <SharedTooltipTrigger
          render={
            <Button
              aria-label={gt`Open full screen`}
              size="icon-xs"
              variant="glass"
              disabled={blobUrl === null}
              onClick={() => setExpanded(true)}
            />
          }
          label={
            <>
              <T>Open full screen</T>
            </>
          }
          side="left"
        >
          <Maximize2Icon className="size-3.5" />
        </SharedTooltipTrigger>
      </div>
      {expanded && blobUrl !== null ? (
        <HtmlRenderDialog
          src={blobUrl}
          htmlRender={reference}
          threadRef={props.threadRef}
          onClose={() => setExpanded(false)}
        />
      ) : null}
    </div>
  );
}
