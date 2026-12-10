import { defineConfig } from '@playwright/test'

// Manual capacity runs: npx playwright test --config playwright.stress.config.ts
// Scale with STRESS_VIEWERS=150. Not part of the normal CI e2e suite.
export default defineConfig({
  testDir: 'tests/stress',
  timeout: 900_000,
  expect: { timeout: 60_000 },
  retries: 0,
  workers: 1,
  reporter: [
    ['list'],
  ],
})
