import {
  type BadgeProps,
  type ButtonProps,
  type CodeProps,
  type DialogProps,
  type FalqUi,
  type MarkdownProps,
  type PopoverProps,
  Portal,
  type TabsProps,
  type TooltipProps,
  useAnchoredPosition,
} from "@falq/sdk";
import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import { lazy, Suspense } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useTheme } from "~/hooks/useTheme";
import { useDiffThemeName } from "~/lib/diffThemeName";
import { cn } from "~/lib/utils";

// Loaded with the first chat, or the first extension that draws either.
const ChatMarkdown = lazy(() => import("~/components/ChatMarkdown"));
const HighlightedCode = lazy(() =>
  import("~/components/chat/MarkdownCodeBlock").then((module) => ({
    default: module.SuspenseShikiCodeBlock,
  })),
);

// `sdk.ui`: the app's components behind props the SDK promises to keep. Their own props follow the
// app's needs, so extensions never get them directly.

function PluginButton(props: ButtonProps) {
  return <Button {...props} />;
}

function PluginBadge(props: BadgeProps) {
  return <Badge {...props} />;
}

function PluginTabs({ tabs, value, defaultValue, onValueChange, label, className }: TabsProps) {
  return (
    <TabsPrimitive.Root
      className={cn("flex min-w-0 flex-col gap-3", className)}
      {...(value === undefined ? { defaultValue: defaultValue ?? tabs[0]?.id } : { value })}
      onValueChange={(next) => onValueChange?.(String(next))}
    >
      <TabsPrimitive.List
        aria-label={label}
        className="flex min-w-0 gap-1 overflow-x-auto border-b"
      >
        {tabs.map((tab) => (
          <TabsPrimitive.Tab
            key={tab.id}
            value={tab.id}
            disabled={tab.disabled}
            className="-mb-px shrink-0 cursor-pointer border-b-2 border-transparent px-2.5 py-1.5 text-muted-foreground text-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-active:border-primary data-active:text-foreground data-disabled:cursor-default data-disabled:opacity-64"
          >
            {tab.title}
          </TabsPrimitive.Tab>
        ))}
      </TabsPrimitive.List>
      {tabs.map((tab) => (
        <TabsPrimitive.Panel key={tab.id} value={tab.id} className="min-w-0 outline-none">
          {tab.content}
        </TabsPrimitive.Panel>
      ))}
    </TabsPrimitive.Root>
  );
}

function PluginDialog({
  open,
  onOpenChange,
  title,
  description,
  footer,
  className,
  children,
}: DialogProps) {
  return (
    <Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DialogPopup className={className}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description == null ? null : <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <DialogPanel>{children}</DialogPanel>
        {footer == null ? null : <DialogFooter>{footer}</DialogFooter>}
      </DialogPopup>
    </Dialog>
  );
}

function PluginPopover({
  trigger,
  open,
  onOpenChange,
  side,
  align,
  className,
  children,
}: PopoverProps) {
  return (
    <Popover
      {...(open === undefined ? {} : { open })}
      onOpenChange={(next) => onOpenChange?.(next)}
    >
      <PopoverTrigger render={trigger} />
      <PopoverPopup side={side} align={align} className={className}>
        {children}
      </PopoverPopup>
    </Popover>
  );
}

function PluginTooltip({ content, side, children }: TooltipProps) {
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipPopup side={side}>{content}</TooltipPopup>
    </Tooltip>
  );
}

function PluginMarkdown({ text, lineBreaks = false, className }: MarkdownProps) {
  return (
    <Suspense fallback={<div className={cn("whitespace-pre-wrap", className)}>{text}</div>}>
      <ChatMarkdown
        text={text}
        cwd={undefined}
        lineBreaks={lineBreaks}
        {...(className === undefined ? {} : { className })}
      />
    </Suspense>
  );
}

function PluginCode({ code, language = "text", className }: CodeProps) {
  const { resolvedTheme } = useTheme();
  const themeName = useDiffThemeName(resolvedTheme);
  return (
    <div dir="ltr" className={cn("chat-markdown min-w-0 text-start", className)}>
      <Suspense
        fallback={
          <pre>
            <code>{code}</code>
          </pre>
        }
      >
        <HighlightedCode
          className={`language-${language}`}
          code={code}
          themeName={themeName}
          isStreaming={false}
        />
      </Suspense>
    </div>
  );
}

export const pluginUi: FalqUi = Object.freeze({
  Button: PluginButton,
  Badge: PluginBadge,
  Tabs: PluginTabs,
  Dialog: PluginDialog,
  Popover: PluginPopover,
  Tooltip: PluginTooltip,
  Markdown: PluginMarkdown,
  Code: PluginCode,
  Portal,
  useAnchoredPosition,
});
