// Bundlers place whole modules, so what the app needs at startup (`terminalCore`) lives apart from the
// schemas that only RPC and HTTP codecs use. Import from here.
export * from "./terminalCore.ts";
export * from "./terminalRpc.ts";
