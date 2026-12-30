import type { ReactNode } from "react";

export interface ClerkProviderProps {
  readonly children?: ReactNode;
  readonly [key: string]: unknown;
}

export function ClerkProvider({ children }: ClerkProviderProps) {
  return <>{children}</>;
}

export function UserButton(_props: Record<string, unknown>) {
  return null;
}

UserButton.UserProfilePage = function UserProfilePage(_props: Record<string, unknown>) {
  return null;
};

export interface StubClerkSession {
  readonly id: string;
  readonly status?: string;
  readonly getToken: (_opts?: Record<string, unknown>) => Promise<string | null>;
}

export interface StubClerkClient {
  readonly activeSessions: ReadonlyArray<StubClerkSession>;
  readonly sessions: ReadonlyArray<StubClerkSession>;
  readonly signIn?: {
    readonly status?: string;
    readonly createdSessionId?: string | null;
    readonly authenticateWithPasskey?: (_opts?: object) => Promise<unknown>;
  };
}

export interface StubClerkInstance {
  readonly loaded: boolean;
  readonly status: string;
  readonly publishableKey: string;
  readonly session: StubClerkSession | null;
  readonly user: {
    readonly id: string;
    readonly primaryEmailAddress?: { readonly emailAddress: string } | null;
  } | null;
  readonly client: StubClerkClient | null;
  readonly __internal_environment?: {
    readonly userSettings?: {
      readonly attributes?: Record<string, { readonly enabled?: boolean }>;
    };
  } | undefined;
  readonly __internal_oauthTransport?: unknown;
  readonly __internal_reloadInitialResources?: () => Promise<void>;
  readonly addListener: (_cb: (resources: unknown) => void) => () => void;
  readonly setActive: (_opts?: object) => Promise<void>;
  readonly openSignIn: (_opts?: object) => void;
  readonly openSignUp: (_opts?: object) => void;
  readonly openUserProfile: (_opts?: object) => void;
  readonly signOut: (_opts?: object) => Promise<void>;
  readonly redirectToSignIn: (_opts?: object) => Promise<void>;
  readonly redirectToSignUp: (_opts?: object) => Promise<void>;
}

export function useAuth(_opts?: object) {
  return {
    isLoaded: true,
    isSignedIn: false,
    userId: null as string | null,
    sessionId: null as string | null,
    orgId: null as string | null,
    getToken: async (_opts?: object): Promise<string | null> => null,
    signOut: async (_opts?: object): Promise<void> => {},
  };
}

export function useClerk(): StubClerkInstance {
  return {
    loaded: true,
    status: "ready",
    publishableKey: "",
    session: null,
    user: null,
    client: null,
    addListener: () => () => {},
    setActive: async () => {},
    openSignIn: () => {},
    openSignUp: () => {},
    openUserProfile: () => {},
    signOut: async () => {},
    redirectToSignIn: async () => {},
    redirectToSignUp: async () => {},
  };
}

export class Clerk implements StubClerkInstance {
  constructor(_publishableKey: string, _options?: object) {}
  loaded = true;
  status = "ready";
  publishableKey = "";
  session: StubClerkSession | null = null;
  user: StubClerkInstance["user"] = null;
  client: StubClerkClient | null = null;
  __internal_environment?: StubClerkInstance["__internal_environment"] | undefined;
  __internal_oauthTransport?: unknown;
  async __internal_reloadInitialResources(): Promise<void> {}
  async load(_options?: object): Promise<void> {}
  addListener(_cb: (resources: unknown) => void): () => void {
    return () => {};
  }
  async setActive(_opts?: object): Promise<void> {}
  openSignIn(_opts?: object): void {}
  openSignUp(_opts?: object): void {}
  openUserProfile(_opts?: object): void {}
  async signOut(_opts?: object): Promise<void> {}
  async redirectToSignIn(_opts?: object): Promise<void> {}
  async redirectToSignUp(_opts?: object): Promise<void> {}
}

export const passkeys = {
  isSupported: () => false,
  get: async (_opts?: object) => null,
  create: async (_opts?: object) => null,
};

export function clerkJSScriptUrl(_opts?: object): string {
  return "";
}

export function clerkUIScriptUrl(_opts?: object): string {
  return "";
}
