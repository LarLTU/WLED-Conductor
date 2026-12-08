// Browser tests: the built UI against two fake controllers (see e2e/serve.ts).
// `npm run test:e2e` builds first, then runs them.

import { defineConfig, devices } from '@playwright/test';

const APP = 'http://127.0.0.1:8790';

export default defineConfig({
  testDir: 'e2e',
  // One app and one setup shared by every test, so they run in order.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  // No retries: the tests build on each other against one app, so a retry would start from the wrong state.
  retries: 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: APP,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'node --import tsx e2e/serve.ts',
    url: `${APP}/api/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'pipe',
    // Stop it cleanly, so the fake controllers and the temporary setup folder go too.
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 },
  },
});
