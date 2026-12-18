import { defineConfig } from 'vitest/config';

// OpenHub Voice end to end: real engine process and models, a WAV instead of a microphone.
// Run from the repository root: npm run test:voice:e2e (see voice/README.md, "Development").
export default defineConfig({
  test: {
    include: ['voice/test/e2e/**/*.test.ts'],
    environment: 'node',
    testTimeout: 90_000,
    fileParallelism: false,
    // One recording at a time: the models are big and the timings are real-time.
    maxConcurrency: 1,
  },
});
