// Bundlers place whole modules, so what the app needs at startup (`settingsCore`) lives apart from the
// schemas that only RPC and HTTP codecs use. Import from here.
export * from "./settingsCore.ts";
export * from "./settingsRpc.ts";
