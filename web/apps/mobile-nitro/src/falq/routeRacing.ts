import {
  classifyRoute,
  createEnvironmentRouteStore,
  DEFAULT_ROUTE_RACE_TIMEOUT_MS,
  DIRECT_ROUTE_HEAD_START_MS,
  type FalqRouteKind,
  type RacedFalqRoute,
  raceFalqRoutes,
  type RaceFalqRoutesOptions,
  type RouteProbeFn,
  type RouteProbeResult,
} from "@falq/client-runtime/plugins";

import { t3Platform } from "../platform/native.ts";

export {
  classifyRoute,
  DEFAULT_ROUTE_RACE_TIMEOUT_MS,
  DIRECT_ROUTE_HEAD_START_MS,
  type FalqRouteKind,
  type RacedFalqRoute,
  raceFalqRoutes,
  type RaceFalqRoutesOptions,
  type RouteProbeFn,
  type RouteProbeResult,
};

const store = createEnvironmentRouteStore(() => t3Platform());

export const saveEnvironmentRoutes = store.saveEnvironmentRoutes;
export const getEnvironmentRoutes = store.getEnvironmentRoutes;
