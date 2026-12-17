import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { conditions: ['gsm-source'] },
  ssr: { resolve: { conditions: ['gsm-source'], externalConditions: ['gsm-source'] } },
  test: {
    include: ['apps/*/test/**/*.test.ts', 'packages/*/test/**/*.test.ts', 'tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'lcov'],
      include: ['apps/*/src/**', 'packages/*/src/**'],
    },
  },
});
