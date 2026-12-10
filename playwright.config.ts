import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  retries: 0,
  workers: 1,
  reporter: [
    ['list'],
  ],
  use: {
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'browser',
      testIgnore: '**/packaged.spec.ts',
    },
    {
      name: 'packaged',
      testMatch: '**/packaged.spec.ts',
    },
  ],
})
