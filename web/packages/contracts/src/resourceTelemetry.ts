// Bundlers place whole modules, so what the app needs at startup (`resourceTelemetryCore`) lives apart from the
// schemas that only RPC and HTTP codecs use. Import from here.
export * from "./resourceTelemetryCore.ts";
export * from "./resourceTelemetryRpc.ts";
