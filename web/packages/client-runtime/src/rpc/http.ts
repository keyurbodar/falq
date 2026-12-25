import { MarkedText, markedTextEnglish, translatableMessage } from "../errors/translatable.ts";
import { msg, type Msg } from "gt-i18n";
import type { EnvironmentScopeRequiredError } from "@t3tools/contracts/environmentConnectHttp";
import {
  EnvironmentHttpApi,
  EnvironmentHttpCommonError,
  type EnvironmentAuthInvalidError,
  type EnvironmentConnectApprovalPendingError,
  type EnvironmentInternalError,
  type EnvironmentOperationForbiddenError,
  type EnvironmentRequestInvalidError,
  type EnvironmentResourceNotFoundError,
} from "@t3tools/contracts/environmentHttp";
import * as HttpObservability from "@t3tools/shared/httpObservability";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as UrlParams from "effect/http/UrlParams";
import type * as HttpApiClient from "effect/http-api/HttpApiClient";

import { loadRemoteRuntime } from "../connection/loadRemoteRuntime.ts";

const isEnvironmentHttpCommonError = Schema.is(EnvironmentHttpCommonError);

export class RemoteEnvironmentAuthFetchError extends Schema.TaggedError<RemoteEnvironmentAuthFetchError>()(
  "RemoteEnvironmentAuthFetchError",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.Defect(),
  },
) {}

class RemoteEnvironmentAuthInvalidJsonError extends Schema.TaggedError<RemoteEnvironmentAuthInvalidJsonError>()(
  "RemoteEnvironmentAuthInvalidJsonError",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.Defect(),
  },
) {}

export class RemoteEnvironmentAuthUndeclaredStatusError extends Schema.TaggedError<RemoteEnvironmentAuthUndeclaredStatusError>()(
  "RemoteEnvironmentAuthUndeclaredStatusError",
  {
    status: Schema.Number,
    requestUrl: Schema.String,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Remote environment endpoint ${{ url: this.requestUrl }} returned undeclared status ${{ status: String(this.status) }}.`,
    ];
  }
}

export class RemoteEnvironmentAuthTimeoutError extends Schema.TaggedError<RemoteEnvironmentAuthTimeoutError>()(
  "RemoteEnvironmentAuthTimeoutError",
  {
    requestUrl: Schema.String,
    timeoutMs: Schema.Number,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Remote environment endpoint ${{ url: this.requestUrl }} timed out after ${{ timeoutMs: String(this.timeoutMs) }}ms.`,
    ];
  }
}

const isRemoteEnvironmentAuthTimeoutError = Schema.is(RemoteEnvironmentAuthTimeoutError);
const isUnansweredRequest = Schema.is(
  Schema.Union([RemoteEnvironmentAuthTimeoutError, RemoteEnvironmentAuthFetchError]),
);
const isUnexpectedAnswer = Schema.is(
  Schema.Union([RemoteEnvironmentAuthUndeclaredStatusError, RemoteEnvironmentAuthInvalidJsonError]),
);

/**
 * A request to `environment` that failed on the way, without the address and status its error is
 * worded with. Null for an error the environment itself explained.
 */
export const environmentRequestFailure = (
  error: unknown,
  environment: string,
): string | Msg | null =>
  isUnansweredRequest(error)
    ? msg`${{ environment }} didn't answer.`
    : isUnexpectedAnswer(error)
      ? msg`${{ environment }} gave an unexpected answer.`
      : null;

export type RemoteEnvironmentRequestError =
  | EnvironmentRequestInvalidError
  | EnvironmentAuthInvalidError
  | EnvironmentScopeRequiredError
  | EnvironmentOperationForbiddenError
  | EnvironmentResourceNotFoundError
  | EnvironmentInternalError
  | EnvironmentConnectApprovalPendingError
  | RemoteEnvironmentAuthFetchError
  | RemoteEnvironmentAuthInvalidJsonError
  | RemoteEnvironmentAuthUndeclaredStatusError
  | RemoteEnvironmentAuthTimeoutError;

export const layerRemoteHttpClient = (
  fetchFn: typeof globalThis.fetch,
): Layer.Layer<HttpClient.HttpClient> =>
  Layer.merge(
    FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFn))),
    HttpObservability.layer,
  );

const remoteApiBaseUrl = (httpBaseUrl: string): string => {
  const url = new URL(httpBaseUrl);
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
};

type EnvironmentHttpApiGroup = keyof typeof EnvironmentHttpApi.groups;

/** A client for one API group. Its codecs, and the code that builds them, load on first use. */
export const makeEnvironmentHttpApiGroupClient = <Group extends EnvironmentHttpApiGroup>(
  httpBaseUrl: string,
  group: Group,
) =>
  loadRemoteRuntime.pipe(
    Effect.mapError(
      (error) =>
        new RemoteEnvironmentAuthFetchError({
          message: error.message,
          ...(error.i18nMessage === undefined ? {} : { i18nMessage: error.i18nMessage }),
          cause: error,
        }),
    ),
    Effect.flatMap(({ RemoteHttpApi }) =>
      RemoteHttpApi.groupClient(remoteApiBaseUrl(httpBaseUrl), group),
    ),
  );

interface UrlEndpoint {
  readonly path: string;
  readonly params: Schema.ConstraintEncoder<unknown> | undefined;
  readonly query: Schema.ConstraintEncoder<unknown> | undefined;
}

const makeEndpointUrl = (baseUrl: string, endpoint: UrlEndpoint) => {
  const encodeParams =
    endpoint.params === undefined ? undefined : Schema.encodeSync(endpoint.params);
  const encodeQuery = endpoint.query === undefined ? undefined : Schema.encodeSync(endpoint.query);
  return (request?: { readonly params?: unknown; readonly query?: unknown }): string => {
    let path = endpoint.path;
    if (encodeParams !== undefined && request?.params !== undefined) {
      const params = encodeParams(request.params) as Record<string, string | undefined>;
      path = path.replace(/:(\w+)/g, (_, key: string) => {
        const value = params[key];
        if (value === undefined) throw new Error(`Missing path parameter: ${key}`);
        // Dot segments survive encoding, and the URL parser would resolve them.
        if (value === "." || value === "..") throw new Error(`Invalid path parameter: ${key}`);
        return encodeURIComponent(value);
      });
    }
    const url = new URL(baseUrl.replace(/\/$/, "") + path);
    if (request?.query !== undefined) {
      const encoded = encodeQuery === undefined ? request.query : encodeQuery(request.query);
      const query = UrlParams.fromInput(encoded as UrlParams.Input);
      for (const [key, value] of query.params) url.searchParams.append(key, String(value));
    }
    return url.toString();
  };
};

type EnvironmentUrlBuilder = HttpApiClient.UrlBuilder<typeof EnvironmentHttpApi>;
const urlBuilders = new Map<string, EnvironmentUrlBuilder>();

/**
 * `HttpApiClient.urlBuilder` for this API, without the HTTP API client that comes with it. An
 * encoder is compiled per endpoint on its first URL, and reused per origin.
 */
export const makeEnvironmentHttpApiUrlBuilder = (httpBaseUrl: string): EnvironmentUrlBuilder => {
  const baseUrl = remoteApiBaseUrl(httpBaseUrl);
  const existing = urlBuilders.get(baseUrl);
  if (existing !== undefined) return existing;
  const builder: Record<string, Record<string, unknown>> = {};
  for (const group of Object.values(EnvironmentHttpApi.groups)) {
    const urls: Record<string, unknown> = {};
    for (const [name, endpoint] of Object.entries(group.endpoints)) {
      let build: ReturnType<typeof makeEndpointUrl> | undefined;
      urls[name] = (request?: Parameters<ReturnType<typeof makeEndpointUrl>>[0]) => {
        build ??= makeEndpointUrl(baseUrl, endpoint as UrlEndpoint);
        return build(request);
      };
    }
    builder[group.identifier] = urls;
  }
  const built = builder as unknown as EnvironmentUrlBuilder;
  urlBuilders.set(baseUrl, built);
  return built;
};

const failRemoteRequest = (
  requestUrl: string,
  cause: unknown,
): Effect.Effect<never, RemoteEnvironmentRequestError> => {
  if (isRemoteEnvironmentAuthTimeoutError(cause)) {
    return Effect.fail(cause);
  }
  if (isEnvironmentHttpCommonError(cause)) {
    return Effect.fail(cause);
  }
  if (Schema.isSchemaError(cause)) {
    return Effect.fail(
      new RemoteEnvironmentAuthInvalidJsonError({
        ...translatableMessage(
          msg`Remote environment endpoint returned an invalid response from ${{ url: requestUrl }}.`,
        ),
        cause,
      }),
    );
  }
  if (HttpClientError.isHttpClientError(cause) && cause.response !== undefined) {
    const response = cause.response;
    if (response.status < 200 || response.status >= 300) {
      return Effect.fail(
        new RemoteEnvironmentAuthUndeclaredStatusError({ requestUrl, status: response.status }),
      );
    }
    return Effect.fail(
      new RemoteEnvironmentAuthInvalidJsonError({
        ...translatableMessage(
          msg`Remote environment endpoint returned an invalid response from ${{ url: requestUrl }}.`,
        ),
        cause,
      }),
    );
  }
  return Effect.fail(
    new RemoteEnvironmentAuthFetchError({
      ...translatableMessage(
        msg`Failed to fetch remote environment endpoint ${{ url: requestUrl }} (${{ cause: String(cause) }}).`,
      ),
      cause,
    }),
  );
};

const REMOTE_REQUEST_HEDGE_DELAY = Duration.seconds(2);

/**
 * Starts one identical attempt if an idempotent request has not settled after
 * `REMOTE_REQUEST_HEDGE_DELAY`: Tailscale can black-hole the first connection after a wake.
 * Once both run, the first success wins; it fails only when both attempts fail.
 */
export const hedgeIdempotentRequest = <A, E, R>(
  request: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.scopedWith((scope) =>
    Effect.forkIn(request, scope, { startImmediately: true }).pipe(
      Effect.flatMap((first) =>
        Fiber.join(first).pipe(
          Effect.timeoutOrElse({
            duration: REMOTE_REQUEST_HEDGE_DELAY,
            orElse: () => Effect.race(Fiber.join(first), request),
          }),
        ),
      ),
    ),
  );

export const executeEnvironmentHttpRequest = <A, E, R>(
  requestUrl: string,
  timeoutMs: number,
  request: Effect.Effect<A, E, R>,
): Effect.Effect<A, RemoteEnvironmentRequestError, R> =>
  request.pipe(
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new RemoteEnvironmentAuthTimeoutError({ requestUrl, timeoutMs })),
        onSome: Effect.succeed,
      }),
    ),
    Effect.catch((cause) => failRemoteRequest(requestUrl, cause)),
  );
