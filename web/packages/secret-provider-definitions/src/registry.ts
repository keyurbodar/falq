export interface SecretProviderDefinition {
  readonly kind: string;
  readonly configSchema: unknown;
  readonly isReference: (value: string) => boolean;
  readonly referencePlaceholder: string;
  readonly invalidReferenceMessage: string;
}

export const builtInSecretProviderDefinitions: {
  readonly definitions: ReadonlyArray<SecretProviderDefinition>;
  readonly all: ReadonlyArray<SecretProviderDefinition>;
  readonly find: (kind: string) => SecretProviderDefinition | undefined;
  readonly get: (kind: string) => SecretProviderDefinition | undefined;
} = {
  definitions: [],
  all: [],
  find: () => undefined,
  get: () => undefined,
};
