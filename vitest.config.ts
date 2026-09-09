import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Tool compilation shells into esbuild; under parallel workers a single
    // compile can queue past vitest's 5s default. Generous, not infinite.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
