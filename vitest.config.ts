import { configDefaults, defineConfig } from 'vitest/config';

const laneSuffixes = ['contract', 'e2e', 'pty'];
const supportsPty = process.versions.bun !== undefined && process.platform !== 'win32';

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
      ...(supportsPty
        ? [
            {
              test: {
                name: 'pty',
                include: ['**/*.pty.test.ts'],
                testTimeout: 30_000,
                sequence: { groupOrder: 1 },
              },
            },
          ]
        : []),
    ],
  },
});
