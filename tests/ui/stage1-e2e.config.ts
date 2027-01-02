import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/ui/stage1-runner.e2e.ts'],
  },
});
