import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/ui/finalize-round-e2e.e2e.ts'],
  },
});
