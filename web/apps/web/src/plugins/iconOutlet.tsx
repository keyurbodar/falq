import { type IconProps, Tokens } from "@falq/sdk";
import type { ComponentType } from "react";

import { HostOutlet } from "./hostOutlets";

type IconComponent = ComponentType<{
  readonly className?: string;
  readonly size?: number;
  readonly "aria-label"?: string;
}>;

/** One of the app's icons, by a name an extension's icon set can match. */
export function IconOutlet({
  icon: Icon,
  name,
  size,
  className,
  label,
}: IconProps & { readonly icon: IconComponent }) {
  const props: IconProps = {
    name,
    ...(size === undefined ? {} : { size }),
    ...(className === undefined ? {} : { className }),
    ...(label === undefined ? {} : { label }),
  };
  return (
    <HostOutlet token={Tokens.Icon} model={() => props}>
      {(passed) => {
        const { size, className, label } = passed ?? props;
        return (
          <Icon
            {...(size === undefined ? {} : { size })}
            {...(className === undefined ? {} : { className })}
            {...(label === undefined ? {} : { "aria-label": label })}
          />
        );
      }}
    </HostOutlet>
  );
}
