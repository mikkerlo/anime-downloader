import { defineConfig } from '@playwright/test'

/**
 * mpv in the built app, on Windows (#835). A directory of its own, like the
 * Shared Library suite, so the `quality` job's `npm run test:e2e` never collects
 * it. Run it with `npm run test:e2e:mpv` after `npm run fetch:mpv`,
 * `npm run build:mpv` and `npm run build`; CI runs it in `mpv-e2e.yml`, on the
 * software graphics device (`MPV_TEST_ADAPTER=software`).
 */
export default defineConfig({
  testDir: './e2e-mpv',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  // A second try would hide the race this suite is there to find.
  retries: 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  timeout: 3 * 60_000,
  expect: { timeout: 15_000 },
  outputDir: 'test-results/mpv'
})
