// Bundlers place whole modules, so what the app needs at startup (`assetsCore`) lives apart from the
// schemas that only RPC and HTTP codecs use. Import from here.
export * from "./assetsCore.ts";
export * from "./assetsRpc.ts";
