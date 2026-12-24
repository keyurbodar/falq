import type { ReactNode } from "react";

export function ClerkProvider({ children }: { children?: ReactNode; [key: string]: unknown }) {
  return <>{children}</>;
}

export function UserButton(_props: Record<string, unknown>) {
  return null;
}

export function useAuth() {
  return {
    isLoaded: true,
    isSignedIn: false,
    userId: null,
    sessionId: null,
    orgId: null,
    getToken: async () => null,
    signOut: async () => {},
  };
}

export function useClerk() {
  return {
    loaded: true,
    client: null,
    session: null,
    user: null,
    openSignIn: () => {},
    openSignUp: () => {},
    openUserProfile: () => {},
    signOut: async () => {},
    redirectToSignIn: async () => {},
  };
}

export const passkeys = {};
export const clerkJSScriptUrl = () => "";
export const clerkUIScriptUrl = () => "";
export type ClerkProviderProps = { children?: ReactNode; [key: string]: unknown };
export type Clerk = Record<string, unknown>;
