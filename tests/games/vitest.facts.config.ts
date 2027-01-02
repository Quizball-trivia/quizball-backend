import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['tests/games/require-assertions.setup.ts'],
    expect: {
      requireAssertions: true,
    },
  },
});
