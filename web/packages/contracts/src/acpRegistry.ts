// Bundlers place whole modules, so what the app needs at startup (`acpRegistryCore`) lives apart from the
// schemas that only RPC and HTTP codecs use. Import from here.
export * from "./acpRegistryCore.ts";
export * from "./acpRegistryRpc.ts";
