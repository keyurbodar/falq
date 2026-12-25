const DATABASE_NAME = "t3code:connection-runtime";
const CATALOG_STORE_NAME = "catalog";
const CATALOG_KEY = "document";

/**
 * The connection catalog that versions before localStorage kept in IndexedDB, or null when this
 * browser never had one. The old database is left alone, so a tab still on that version works.
 */
export async function readLegacyCatalog(): Promise<string | null> {
  if (typeof indexedDB === "undefined") return null;
  // Opening a missing database creates it. Browsers without `databases()` are asked by opening.
  const known = await indexedDB.databases?.();
  if (known !== undefined && !known.some((database) => database.name === DATABASE_NAME)) {
    return null;
  }
  const database = await new Promise<IDBDatabase | null>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME);
    let missing = false;
    request.addEventListener("upgradeneeded", () => {
      missing = true;
      request.transaction?.abort();
    });
    request.addEventListener("error", () => (missing ? resolve(null) : reject(request.error)));
    request.addEventListener("success", () => resolve(request.result));
  });
  if (database === null) return null;
  try {
    if (!database.objectStoreNames.contains(CATALOG_STORE_NAME)) return null;
    return await new Promise<string | null>((resolve, reject) => {
      const request = database
        .transaction(CATALOG_STORE_NAME, "readonly")
        .objectStore(CATALOG_STORE_NAME)
        .get(CATALOG_KEY);
      request.addEventListener("error", () => reject(request.error));
      request.addEventListener("success", () =>
        resolve(typeof request.result === "string" ? request.result : null),
      );
    });
  } finally {
    database.close();
  }
}
