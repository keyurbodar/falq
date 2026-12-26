export * from "./catalog.ts";
export * from "./diagnosis.ts";
export * as Connectivity from "./connectivity.ts";
export * as CredentialStore from "./credentialStore.ts";
export { type ConnectionDriverProgress, type EnvironmentConnectionLease } from "./driver.ts";
export * from "./errors.ts";
export * from "./pullRequestRoutingPermissions.ts";
export * from "./hostFreeze.ts";
export * as Connection from "./layer.ts";
export * from "./model.ts";
export * as ConnectionOnboarding from "./onboarding.ts";
export * from "./presentation.ts";
export * as ProfileStore from "./profileStore.ts";
export * from "./routes.ts";
export { type RouteCheck } from "./driver.ts";
export * as EnvironmentRegistry from "./registryTag.ts";
// Flat so consumers' inferred types can name them.
export { EnvironmentNotRegisteredError, PlatformEnvironmentRemovalError } from "./registryTag.ts";
export * as EnvironmentSupervisor from "./supervisorTag.ts";
export { falqLayerWithOptions, type FalqConnectionLayerOptions } from "./falqLayer.ts";
export * as Wakeups from "./wakeups.ts";

// The relay barrel holds the whole relay client. These are the parts the app needs before it loads.
export * as ManagedRelay from "../relay/managedRelay.ts";
export * from "../relay/managedRelaySession.ts";
export { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
// Flat so consumers' inferred command types can name it.
export { OutdatedHostUpdateError } from "./outdatedHostUpdate.ts";
