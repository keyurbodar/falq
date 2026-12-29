const DRAFT_IMAGE_DB_NAME = "falq-draft-images";
const DRAFT_IMAGE_DB_VERSION = 1;
const DRAFT_IMAGE_STORE_NAME = "images";

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDraftImageDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  if (dbPromise !== null) {
    return dbPromise;
  }
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(DRAFT_IMAGE_DB_NAME, DRAFT_IMAGE_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(DRAFT_IMAGE_STORE_NAME)) {
          db.createObjectStore(DRAFT_IMAGE_STORE_NAME);
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
      request.onblocked = () => {
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });
  return dbPromise;
}

/** Saves a heavy composer draft image `dataUrl` into IndexedDB. Returns `false` if unavailable. */
export async function saveDraftImageDataUrl(key: string, dataUrl: string): Promise<boolean> {
  if (!key || !dataUrl) return false;
  const db = await openDraftImageDb();
  if (!db) return false;
  return new Promise<boolean>((resolve) => {
    try {
      const tx = db.transaction(DRAFT_IMAGE_STORE_NAME, "readwrite");
      tx.objectStore(DRAFT_IMAGE_STORE_NAME).put(dataUrl, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

/** Loads a composer draft image `dataUrl` from IndexedDB, or `null` when missing/unavailable. */
export async function loadDraftImageDataUrl(key: string): Promise<string | null> {
  if (!key) return null;
  const db = await openDraftImageDb();
  if (!db) return null;
  return new Promise<string | null>((resolve) => {
    try {
      const tx = db.transaction(DRAFT_IMAGE_STORE_NAME, "readonly");
      const req = tx.objectStore(DRAFT_IMAGE_STORE_NAME).get(key);
      req.onsuccess = () => {
        resolve(typeof req.result === "string" && req.result.length > 0 ? req.result : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Best-effort removal of a composer draft image from IndexedDB. */
export async function deleteDraftImageDataUrl(key: string): Promise<void> {
  if (!key) return;
  const db = await openDraftImageDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(DRAFT_IMAGE_STORE_NAME, "readwrite");
      tx.objectStore(DRAFT_IMAGE_STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
