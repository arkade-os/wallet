import { defineConfig } from '@playwright/test'

// Drives a wallet already served on :3002 against mutinynet:
//   VITE_OPERATOR_URL=https://mutinynet.arkade.sh pnpm start
//   PROFILE=/path/to/browser-profile PHASE=create pnpm exec playwright test -c mutinynet/playwright.config.ts
export default defineConfig({
  testDir: '.',
  testMatch: 'executor.pw.ts',
  timeout: 15 * 60_000,
  workers: 1,
  reporter: 'list',
})
