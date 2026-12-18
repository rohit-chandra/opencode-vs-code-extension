import { defineConfig } from 'vitest/config';

// End-to-end tests start real processes (opencode, claude, codex, mock servers), so they run serially.
export default defineConfig({
  test: {
    include: ['test/e2e/**/*.test.ts'],
    environment: 'node',
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    pool: 'forks',
    // GitHub's Windows and macOS runners are slow and uneven, and these tests time real CLIs:
    // a failed test runs once more there before it fails the job. Linux, and every local run,
    // get no second try, and vitest still lists a test that needed one.
    retry: process.env.CI && process.platform !== 'linux' ? 1 : 0,
  },
});
