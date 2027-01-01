import { defineConfig } from '@playwright/test';

/**
 * End-to-end tests: real browsers against the local relay (wrangler dev) and the client dev server.
 * Run with `npm run e2e`. Both servers are reused if already running.
 */
export default defineConfig({
  testDir: 'e2e',
  timeout: 15 * 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: 'https://localhost:5199/',
    ignoreHTTPSErrors: true,
  },
  webServer: [
    { command: 'npm run dev:local -w @fairpoker/relay', url: 'http://127.0.0.1:8787/', reuseExistingServer: true, timeout: 60_000 },
    { command: 'npm run dev -w @fairpoker/client', url: 'https://localhost:5199/', ignoreHTTPSErrors: true, reuseExistingServer: true, timeout: 60_000 },
  ],
});
