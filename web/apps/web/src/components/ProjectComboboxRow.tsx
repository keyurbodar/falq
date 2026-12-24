import type { ReactNode } from "react";

/** The pin keeps the far-right column. */
export function ProjectRowActions(props: { readonly pin?: ReactNode }) {
  return (
    <span className="ml-auto flex shrink-0 items-center pointer-coarse:gap-1">
      {props.pin ?? <span className="size-7 sm:size-6" />}
    </span>
  );
}
