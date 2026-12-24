import { makeSecretProviderDefinitionRegistry } from "./definition.ts";
import * as OnePassword from "./onepassword.ts";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
]);
