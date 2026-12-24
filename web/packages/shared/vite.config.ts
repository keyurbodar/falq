import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    setupFiles: [
      "./src/testing/i18n.ts",
      "./src/testing/longTempDir.ts",
      "./src/testing/providerEnv.ts",
      "./src/testing/gitEnv.ts",
    ],
  },
});
