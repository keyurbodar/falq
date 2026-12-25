// Closed shadow roots cannot be read, so a test sees into one only by watching it being made. Import
// this before anything that loads `sealedDialog.tsx`, which keeps the browser's own function.

const roots = new Map<Element, ShadowRoot>();
const attachShadow = Element.prototype.attachShadow;
Element.prototype.attachShadow = function (init) {
  const root = attachShadow.call(this, init);
  roots.set(this, root);
  return root;
};

/** The open sealed surface's inside, or null. */
export function sealedRoot(): ShadowRoot | null {
  const host = document.querySelector("[data-falq-sealed]");
  return (host && roots.get(host)) ?? null;
}
