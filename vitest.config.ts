import { defineConfig } from "vitest/config";
export default defineConfig({
  test: { include: ["{server,shared}/**/*.test.ts"], maxWorkers: 4 },
});
