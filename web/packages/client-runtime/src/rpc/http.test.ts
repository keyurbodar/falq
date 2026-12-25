import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { makeEnvironmentHttpApiGroupClient, makeEnvironmentHttpApiUrlBuilder } from "./http.ts";

const recordingClient = (requested: Array<string>) =>
  HttpClient.make((request, url) => {
    requested.push(url.toString());
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })));
  });

const metadataClient = (httpClient: HttpClient.HttpClient, httpBaseUrl: string) =>
  makeEnvironmentHttpApiGroupClient(httpBaseUrl, "metadata").pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

describe("environment HTTP API clients", () => {
  it.effect("are reused per HTTP client and origin, and send through their own", () =>
    Effect.gen(function* () {
      const toFirst: Array<string> = [];
      const toSecond: Array<string> = [];
      const first = recordingClient(toFirst);
      const second = recordingClient(toSecond);

      const client = yield* metadataClient(first, "https://a.test/some/path");
      expect(yield* metadataClient(first, "https://a.test/")).toBe(client);

      yield* Effect.ignore((yield* metadataClient(first, "https://b.test/")).descriptor());
      yield* Effect.ignore((yield* metadataClient(second, "https://a.test/")).descriptor());
      expect(toFirst).toEqual(["https://b.test/.well-known/t3/environment"]);
      expect(toSecond).toEqual(["https://a.test/.well-known/t3/environment"]);

      expect(makeEnvironmentHttpApiUrlBuilder("https://a.test/x")).toBe(
        makeEnvironmentHttpApiUrlBuilder("https://a.test/"),
      );
      expect(makeEnvironmentHttpApiUrlBuilder("https://b.test/").metadata.descriptor()).toBe(
        "https://b.test/.well-known/t3/environment",
      );
    }),
  );
});

describe("environment HTTP API URLs", () => {
  type Build = (request?: { readonly params?: object; readonly query?: object }) => string;
  const baseUrl = "https://a.test/";
  const ours = makeEnvironmentHttpApiUrlBuilder(baseUrl) as unknown as Record<
    string,
    Record<string, Build>
  >;
  const effects = HttpApiClient.urlBuilder(EnvironmentHttpApi, {
    baseUrl,
  }) as unknown as typeof ours;
  const attempt = (build: () => string) => {
    try {
      return build();
    } catch (error) {
      return `threw ${String(error)}`;
    }
  };

  it("match the ones the HTTP API client requests, for every endpoint", () => {
    const value = "a b/ü?#%";
    const query = { limit: 5, benchmarks: "1", model: "m & m", beforePosition: 3 };
    let compared = 0;
    for (const [group, endpoints] of Object.entries(effects)) {
      expect(Object.keys(ours[group]!)).toEqual(Object.keys(endpoints));
      for (const [name, theirs] of Object.entries(endpoints)) {
        const path = theirs();
        const params = Object.fromEntries(
          [...path.matchAll(/:(\w+)/g)].map(([, key]) => [key!, value]),
        );
        for (const request of [
          undefined,
          { params },
          { query },
          { params, query },
          { params: {} },
        ]) {
          expect(attempt(() => ours[group]![name]!(request))).toBe(attempt(() => theirs(request)));
          compared += 1;
        }
      }
    }
    expect(compared).toBeGreaterThan(100);
  });

  it("encode params and query, and refuse dot segments", () => {
    const urls = makeEnvironmentHttpApiUrlBuilder(baseUrl);
    const threadId = ThreadId.make("a b/c");
    expect(urls.orchestration.threadTranscript({ params: { threadId } })).toBe(
      "https://a.test/api/orchestration/threads/a%20b%2Fc/transcript",
    );
    expect(() =>
      urls.orchestration.threadTranscript({ params: { threadId: ThreadId.make("..") } }),
    ).toThrow("Invalid path parameter: threadId");
  });
});
