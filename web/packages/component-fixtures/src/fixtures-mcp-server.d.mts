import type { FixtureRegistry } from "./index.ts";

export interface McpJsonRpcMessage {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

export interface McpJsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null | undefined;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

export function handleFixturesMcpMessage(
  msg: McpJsonRpcMessage,
  registry?: FixtureRegistry,
): Promise<McpJsonRpcResponse | null>;

export function startStdioMcpServer(registry?: FixtureRegistry): void;
