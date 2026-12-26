// Shared worker entrypoint for both Office and binary archive previews so Vite emits a single
// `@zip.js/zip.js` chunk instead of duplicating it across two separate worker builds.
const ready =
  self.name === "office" ? import("./officePreview.worker") : import("./binaryPreview.worker");

const queued: MessageEvent[] = [];
let loaded = false;

const bufferMessage = (event: MessageEvent) => {
  if (!loaded) queued.push(event);
};

self.addEventListener("message", bufferMessage);

void ready.then(() => {
  loaded = true;
  self.removeEventListener("message", bufferMessage);
  for (const event of queued.splice(0)) {
    self.dispatchEvent(new MessageEvent("message", { data: event.data }));
  }
});
