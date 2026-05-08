import { defineConfig } from 'vitest/config';

// Root vitest config. Per-package tests will live alongside their sources in subsequent tasks.
// `passWithNoTests` keeps CI green while Phase 1 only bootstraps the workspace.
export default defineConfig({
  test: {
    passWithNoTests: true,
    include: ['**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/cdk.out/**'],
  },
});
