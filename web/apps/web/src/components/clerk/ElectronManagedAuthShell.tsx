import { passkeys } from "~/cloud/clerkStub";
import { ClerkProvider } from "~/cloud/clerkStub";
import { clerkUIScriptUrl } from "~/cloud/clerkStub";
import type { ReactNode } from "react";

import { ManagedRelayAuthProvider } from "../../cloud/managedAuth";
import { clerkAppearance } from "./clerkAppearance";
import { preloadClerkScript } from "./preloadClerkScript";

/** Load only lazily inside desktop; clerk-js is statically bundled and would otherwise enter every
 * client's startup graph. */
export default function ElectronManagedAuthShell({
  publishableKey,
  children,
}: {
  readonly publishableKey: string;
  readonly children: ReactNode;
}) {
  preloadClerkScript(clerkUIScriptUrl({ publishableKey }));
  return (
    <ClerkProvider appearance={clerkAppearance} publishableKey={publishableKey} passkeys={passkeys}>
      <ManagedRelayAuthProvider>{children}</ManagedRelayAuthProvider>
    </ClerkProvider>
  );
}
