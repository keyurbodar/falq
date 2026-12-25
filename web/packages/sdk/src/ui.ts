import type {
  AriaAttributes,
  ComponentType,
  CSSProperties,
  MouseEvent,
  ReactElement,
  ReactNode,
  RefObject,
} from "react";

import type { AnchoredPositionOptions, AnchorSide } from "./anchoredPosition.ts";
import type { PortalProps } from "./components.ts";

export interface ButtonProps extends AriaAttributes {
  readonly variant?:
    | "default"
    | "secondary"
    | "outline"
    | "ghost"
    | "link"
    | "destructive"
    | "destructive-outline";
  /** The `icon` sizes are square. Give those an `aria-label`. */
  readonly size?: "xs" | "sm" | "default" | "lg" | "icon-xs" | "icon-sm" | "icon";
  readonly type?: "button" | "submit" | "reset";
  readonly disabled?: boolean;
  readonly title?: string;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  readonly children?: ReactNode;
}

export interface BadgeProps {
  readonly variant?:
    | "default"
    | "secondary"
    | "outline"
    | "info"
    | "success"
    | "warning"
    | "error"
    | "destructive";
  readonly size?: "sm" | "default" | "lg";
  readonly title?: string;
  readonly className?: string;
  readonly children?: ReactNode;
}

export interface TabItem {
  readonly id: string;
  readonly title: ReactNode;
  readonly content: ReactNode;
  readonly disabled?: boolean;
}

export interface TabsProps {
  readonly tabs: readonly TabItem[];
  /** The open tab. Leave out to let the component keep it, starting at `defaultValue`. */
  readonly value?: string;
  /** Default: the first tab. */
  readonly defaultValue?: string;
  readonly onValueChange?: (id: string) => void;
  /** Names the tab list for assistive technology. */
  readonly label?: string;
  readonly className?: string;
}

export interface DialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly footer?: ReactNode;
  readonly className?: string;
  readonly children?: ReactNode;
}

export interface PopoverProps {
  /** One element, which opens the popover when clicked. */
  readonly trigger: ReactElement;
  /** Leave out to let the component keep it. */
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly side?: AnchorSide;
  readonly align?: "start" | "center" | "end";
  readonly className?: string;
  readonly children?: ReactNode;
}

export interface TooltipProps {
  readonly content: ReactNode;
  readonly side?: AnchorSide;
  /** One element, which shows the tooltip on hover and focus. */
  readonly children: ReactElement;
}

export interface MarkdownProps {
  readonly text: string;
  /** Keeps single line breaks, as chat messages do. */
  readonly lineBreaks?: boolean;
  readonly className?: string;
}

export interface CodeProps {
  readonly code: string;
  /** A fence language, such as `ts`. Leave out for plain text. */
  readonly language?: string;
  readonly className?: string;
}

/** Falq's own components, so that an extension looks and behaves like the app around it. */
export interface FalqUi {
  readonly Button: ComponentType<ButtonProps>;
  readonly Badge: ComponentType<BadgeProps>;
  readonly Tabs: ComponentType<TabsProps>;
  readonly Dialog: ComponentType<DialogProps>;
  readonly Popover: ComponentType<PopoverProps>;
  readonly Tooltip: ComponentType<TooltipProps>;
  /** Markdown as the chat draws it, code blocks included. */
  readonly Markdown: ComponentType<MarkdownProps>;
  /** Highlighted code, without the frame and buttons of a chat's code block. */
  readonly Code: ComponentType<CodeProps>;
  readonly Portal: ComponentType<PortalProps>;
  readonly useAnchoredPosition: (
    anchor: RefObject<Element | null>,
    floating: RefObject<HTMLElement | null>,
    options?: AnchoredPositionOptions,
  ) => { readonly style: CSSProperties; readonly side: AnchorSide };
}
