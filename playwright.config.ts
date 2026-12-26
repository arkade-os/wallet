import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './src/test/e2e',
  timeout: 60000,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 5 : 0,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: 'http://localhost:3002',
    headless: true,
    viewport: { width: 1280, height: 800 },
    trace: 'on-first-retry',
    permissions: ['clipboard-read', 'clipboard-write'],
    actionTimeout: 30000,
    navigationTimeout: 30000,
    contextOptions: { reducedMotion: 'reduce' },
  },
  webServer: [
    {
      command:
        'cross-env VITE_NOSTR_RELAY_URL=ws://localhost:7777 VITE_EXECUTOR_ENABLED=false VITE_DELEGATE_ENABLED=false pnpm start',
      port: 3002,
    },
    // The same app with the Executor on, its build default, for executor.test.ts: the build switch overrides
    // the stored config, so a test cannot turn the Executor on in the server above.
    {
      command:
        'cross-env VITE_NOSTR_RELAY_URL=ws://localhost:7777 VITE_DELEGATE_ENABLED=false pnpm exec vite --port 3004 --strictPort',
      port: 3004,
    },
  ],
  projects: [
    {
      name: 'Mobile Chrome',
      use: { ...devices['Pixel 7'] },
    },
    {
      name: 'Google Chrome',
      use: { ...devices['Desktop Chrome'], channel: 'chrome', viewport: { width: 1920, height: 1080 } },
    },
  ],
})
