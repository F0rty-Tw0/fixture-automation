import { defineConfig } from 'eslint/config';
import { playwright, recommended, vitest } from 'lint-suite/eslint';

const BUNDLED_API_DEPENDENCIES = [
  '@fastify/static',
  'ajv',
  'ajv-draft-04',
  'ajv-formats',
  'fastify',
  'fastify-type-provider-zod',
  'openapi-typescript',
  'pino-http-print',
  'zod'
];

export default defineConfig([
  ...recommended,
  ...vitest,
  ...playwright,
  {
    // pino loads this transport by name, from `studio-logger.config.ts`.
    files: ['apps/fixture-studio-api/package.json'],
    rules: {
      'modular-boundaries/dependency-checks': ['error', { ignoredDependencies: ['pino-http-print'] }]
    }
  },
  {
    // The published CLI bundles the API by file path; its `build.ts` fails on an unused or undeclared dependency.
    files: ['apps/fixture-studio-cli/package.json'],
    rules: {
      'modular-boundaries/dependency-checks': ['error', { ignoredDependencies: BUNDLED_API_DEPENDENCIES }]
    }
  },
  {
    files: ['*.config.ts'],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: './tsconfig.tools.json',
        tsconfigRootDir: import.meta.dirname
      }
    }
  },
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/out-tsc/**',
      '.nx/**',
      '.angular/**',
      '**/coverage/**',
      '**/tmp/**',
      '**/test/fixtures/**'
    ]
  }
]);
