import * as SecureRandom from "effect/crypto/SecureRandom";

/** Random values for the whole app. The DPoP key lives in `dpopKey.ts`, which only relay loads. */
export const layer = SecureRandom.layerWebCrypto;
