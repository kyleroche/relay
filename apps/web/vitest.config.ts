import path from "node:path";
import { defineConfig } from "vitest/config";

// Modules under lib/, without Next: the pure ones (session tokens, route classification), and the board surfaces on an
// in-memory board and an in-memory database.
export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname) } },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // The first test of a file that reads the demo board starts it and the in-memory database, which takes more than
    // vitest's 5 seconds on a slow runner. The other packages allow the same.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
