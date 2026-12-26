// Bundlers place whole modules, so what the app needs at startup (`ipcCore`) lives apart from the
// schemas that only RPC and HTTP codecs use. Import from here.
export * from "./ipcCore.ts";
export * from "./ipcRpc.ts";
