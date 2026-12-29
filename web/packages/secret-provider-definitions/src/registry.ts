export const builtInSecretProviderDefinitions = {
  definitions: [] as ReadonlyArray<{ readonly kind: string; readonly configSchema: unknown }>,
  all: [] as ReadonlyArray<{ readonly kind: string; readonly configSchema: unknown }>,
  find: (_kind: string) => undefined,
  get: (_kind: string) => undefined,
};
