import { createEnvironmentCatalogAtoms } from "@falq/client-runtime/state/connections";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const environmentCatalog = createEnvironmentCatalogAtoms(connectionAtomRuntime);
