import { defineConfig } from 'vitest/config';

// Integration tests that need the local compose database. Run only through `pnpm db:test`, which applies
// the local-only guard first. Files run one at a time: they share one Postgres cluster.
export default defineConfig({
  test: {
    include: [
      'scripts/tests/**/*.db-test.mjs',
      'packages/*/src/**/*.db-test.ts',
      'apps/*/test/**/*.db-test.ts',
    ],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
