import createClient from "openapi-fetch";
import type { paths } from "./falqOpenApi.d.ts";

export type { paths, components, operations } from "./falqOpenApi.d.ts";

/**
 * Compiler-checked REST client generated directly from Rust's `utoipa-axum` OpenAPI 3.1 spec.
 * Any route not registered in `crates/falq-api/src/rest.rs` is a TypeScript compile error.
 */
export function createFalqRestClient(baseUrl: string, headers?: Record<string, string>) {
  return createClient<paths>({
    baseUrl,
    headers: {
      Accept: "application/json",
      ...headers,
    },
  });
}
