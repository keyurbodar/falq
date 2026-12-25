import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

type EnvironmentHttpApiGroup = keyof typeof EnvironmentHttpApi.groups;

const buildGroupClient = <Group extends EnvironmentHttpApiGroup>(
  httpClient: HttpClient.HttpClient,
  group: Group,
  baseUrl: string,
) => HttpApiClient.group(EnvironmentHttpApi, { httpClient, group, baseUrl });

// Building one compiles a codec per endpoint, which on a phone costs more than the request.
// They are reused per origin: the API registers no client middleware, so the context a group
// client captures when built is never read.
const groupClients = new WeakMap<HttpClient.HttpClient, Map<string, unknown>>();

export const groupClient = <Group extends EnvironmentHttpApiGroup>(baseUrl: string, group: Group) =>
  Effect.flatMap(HttpClient.HttpClient, (httpClient) => {
    const key = `${group} ${baseUrl}`;
    let clients = groupClients.get(httpClient);
    if (clients === undefined) {
      clients = new Map();
      groupClients.set(httpClient, clients);
    }
    const cached = clients.get(key) as
      | Effect.Success<ReturnType<typeof buildGroupClient<Group>>>
      | undefined;
    if (cached !== undefined) return Effect.succeed(cached);
    return buildGroupClient(httpClient, group, baseUrl).pipe(
      Effect.map((client) => {
        clients.set(key, client);
        return client;
      }),
    );
  });
