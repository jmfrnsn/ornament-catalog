import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // Tests must never touch the network; the HTTP client is always given a fake fetch.
    restoreMocks: true,
  },
});
