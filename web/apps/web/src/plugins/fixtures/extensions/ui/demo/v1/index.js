// A built bundle, as the extension builder writes it: React and the SDK come from the page.
const { React, sdk: Sdk } = globalThis.__FALQ_SDK__;
const h = React.createElement;

export default Sdk.definePlugin((sdk) => {
  const count = sdk.pageSlot("count", 0);
  sdk.wrap(Sdk.Tokens.Header, ({ BuiltIn }) => {
    const [value, setValue] = count.use();
    const [local, setLocal] = React.useState(0);
    const onClick = () => {
      setValue(value + 1);
      setLocal(local + 1);
    };
    return h(
      "div",
      { className: "demo-ext" },
      h("button", { onClick }, `v1 kept ${value} local ${local}`),
      h(BuiltIn),
    );
  });
  return () => {
    globalThis.demoDisposed = (globalThis.demoDisposed ?? 0) + 1;
  };
});
