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

export function isFencedHtmlRenderLanguage(language: string): boolean {
  return FENCED_HTML_RENDER_LANGUAGES.has(language.trim().toLowerCase());
}

export function buildFencedHtmlRenderBlobUrl(html: string): string {
  const bootstrapped = injectHtmlRenderBootstrap(html);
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

  const src = useMemo(() => buildFencedHtmlRenderBlobUrl(props.html), [props.html]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes the Blob URL created for the fenced HTML document on update or unmount
  useEffect(() => () => URL.revokeObjectURL(src), [src]);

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
      <HtmlRenderDocument
        src={src}
        title={props.title}
        threadRef={props.threadRef}
        className="block size-full"
        containScroll
        awaitingHeight={contentHeight === undefined}
        onContentHeight={(displayHeight) => setContentHeight(displayHeight)}
      />
      <div className="absolute end-2 top-2 flex gap-1 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/html-render:opacity-100 pointer-coarse:opacity-100">
        <SharedTooltipTrigger
          render={
            <Button
              aria-label={gt`Open full screen`}
              size="icon-xs"
              variant="glass"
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
      {expanded ? (
        <HtmlRenderDialog
          src={src}
          htmlRender={reference}
          threadRef={props.threadRef}
          onClose={() => setExpanded(false)}
        />
      ) : null}
    </div>
  );
}
