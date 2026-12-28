import {
  configuredSecretSources,
  type SecretRequestSource,
} from "@falq/client-runtime/secret-request";
import { hasFeatureFlag } from "@falq/client-runtime/state/server";
import { AuthProvidersManageScope } from "@falq/contracts/auth";
import type { EnvironmentId } from "@falq/contracts/baseSchemas";
import type { ServerSettings } from "@falq/contracts/settings";
import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";

export const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];
const EMPTY_SECRET_PROVIDERS: ServerSettings["secretProviders"] = {};

export function useSecretRequestSources(environmentId: EnvironmentId) {
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const supportsReferences = useAtomValue(
    configAtom,
    (config) =>
      hasFeatureFlag(config, "secretProviders") && config?.secretRequestReferences === true,
  );
  const secretProviders = useAtomValue(
    configAtom,
    (config) => config?.settings.secretProviders ?? EMPTY_SECRET_PROVIDERS,
  );
  const messages = useMessages();
  // The server accepts a reference answer only with this scope; without it the card is typed.
  const canUseReferences = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  return canUseReferences && supportsReferences
    ? configuredSecretSources(secretProviders, messages)
    : NO_SOURCES;
}
