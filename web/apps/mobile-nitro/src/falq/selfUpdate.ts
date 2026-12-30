import {
  type CheckForFalqMobileUpdateParams,
  compareSemver,
  createSelfUpdateController,
  DEFAULT_GITHUB_RELEASES_URL,
  type DownloadAndInstallUpdateOptions,
  type DownloadAndInstallUpdateResult,
  type FalqApkArtifact,
  type FalqApkFlavor,
  type FalqMobileUpdateInfo,
} from "@falq/client-runtime/plugins";

import { platformFetch } from "../platform/globals.ts";
import { t3Platform, toArrayBuffer } from "../platform/native.ts";

export {
  type CheckForFalqMobileUpdateParams,
  compareSemver,
  DEFAULT_GITHUB_RELEASES_URL,
  type DownloadAndInstallUpdateOptions,
  type DownloadAndInstallUpdateResult,
  type FalqApkArtifact,
  type FalqApkFlavor,
  type FalqMobileUpdateInfo,
};

const controller = createSelfUpdateController({
  fetchFn: platformFetch,
  getAppVersion: () => t3Platform().appVersion(),
  writeCacheFileBytes: async (relativePath, bytes) => {
    await t3Platform().writeCacheFileBytes(relativePath, toArrayBuffer(bytes));
  },
  digestSha256: (bytes) => {
    const native = t3Platform();
    return typeof native.digest === "function"
      ? new Uint8Array(native.digest("SHA-256", toArrayBuffer(bytes)))
      : null;
  },
});

export const verifySha256Hex = controller.verifySha256Hex;
export const checkForFalqMobileUpdate = controller.checkForFalqMobileUpdate;
export const downloadAndInstallUpdate = controller.downloadAndInstallUpdate;
