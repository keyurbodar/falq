import { defineConfig } from "vite-plus";

// The tests inline the web app's terminal engine.
export default defineConfig({ assetsInclude: ["**/*.wasm"] });
