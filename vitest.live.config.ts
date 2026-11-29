import { defineConfig } from 'vitest/config';

// Opt-in live smoke tests: real network + real LLM. Run with `npm run test:live`.
export default defineConfig({
  test: {
    include: ['test/live/**/*.test.ts'],
    environment: 'node',
    testTimeout: 600_000,
    hookTimeout: 120_000,
    pool: 'forks',
    env: { LIVE: '1' },
  },
});
