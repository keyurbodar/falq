import type { ReactNode } from "react";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/**
 * A control an administrator's policy turns off: shown inert, with the policy's reason on hover
 * and focus. Without a reason it renders the control untouched.
 */
export function ManagedControl({
  reason,
  children,
}: {
  reason: string | undefined;
  children: ReactNode;
}) {
  if (reason === undefined) return children;
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          role="group"
          aria-disabled="true"
          aria-label={reason}
          className="inline-flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={reason}
    >
      <span inert className="inline-flex opacity-50">
        {children}
      </span>
    </SharedTooltipTrigger>
  );
}
