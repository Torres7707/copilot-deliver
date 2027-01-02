import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/e2e-ui-flow/scenario-03-playwright.e2e.ts'],
    testTimeout: 300_000,
    hookTimeout: 120_000,
  },
});
