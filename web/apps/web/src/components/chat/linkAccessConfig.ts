import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { msg, type Msg } from "gt-react";
import { EyeIcon, type LucideIcon } from "lucide-react";

import { runtimeModeConfig } from "./runtimeModeConfig";

export const accessConfig: Record<
  AuthMcpClientAccess,
  { readonly label: string | Msg; readonly description: string; readonly icon: LucideIcon }
> = {
  "read-only": {
    label: msg("Read only"),
    description: msg("Read projects and threads. Cannot start, message or change anything."),
    icon: EyeIcon,
  },
  ...runtimeModeConfig,
};
