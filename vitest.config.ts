import { configDefaults, defineConfig } from 'vitest/config';

const laneSuffixes = ['contract', 'e2e'];

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    projects: [
      {
        test: {
          name: 'unit',
          include: ['**/*.test.ts'],
          exclude: [...configDefaults.exclude, ...laneSuffixes.map((suffix) => `**/*.${suffix}.test.ts`)],
          testTimeout: 5_000,
        },
      },
      {
        test: {
          name: 'contract',
          include: ['**/*.contract.test.ts'],
          testTimeout: 15_000,
        },
      },
      {
        test: {
          name: 'e2e',
          include: ['**/*.e2e.test.ts'],
          testTimeout: 30_000,
        },
      },
    ],
  },
});
