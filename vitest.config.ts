import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.ts', 'test/integration/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['test/setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: 'forks',
    env: { LLM_MODE: 'live', LOG_LEVEL: 'silent' },
    coverage: {
      provider: 'v8',
      include: ['src/extract/**', 'src/skills/**', 'src/core/**'],
      thresholds: { lines: 80 },
    },
  },
});
