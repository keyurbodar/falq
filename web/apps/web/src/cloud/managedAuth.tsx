import type { ReactNode } from "react";

export function deactivateManagedRelayAuthentication(): void {}

export function activateManagedRelayAuthentication(
  _accountId: string,
  _getToken: () => Promise<string | null>,
): void {}

export const isRestoredAccount = (_accountId: string) => false;

export function ManagedRelayAuthProvider({ children }: { readonly children: ReactNode }) {
  return <>{children}</>;
}
