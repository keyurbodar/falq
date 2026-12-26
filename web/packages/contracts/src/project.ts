// Bundlers place whole modules, so what the app needs at startup (`projectCore`) lives apart from the
// schemas that only RPC and HTTP codecs use. Import from here.
export * from "./projectCore.ts";
export * from "./projectRpc.ts";
