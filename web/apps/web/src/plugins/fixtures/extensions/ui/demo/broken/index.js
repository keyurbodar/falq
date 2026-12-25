export default (sdk) => {
  sdk.wrap(globalThis.__FALQ_SDK__.sdk.Tokens.Header, () => null);
  throw new Error("setup failed");
};
