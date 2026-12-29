import { defineConfig, devices } from '@playwright/test'
import tauriConfig from './src-tauri/tauri.conf.json'

const port = Number(process.env.WAE_E2E_PORT ?? new URL(tauriConfig.build.devUrl).port)
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error('WAE_E2E_PORT must be a valid TCP port')
}
const workers = process.env.WAE_E2E_WORKERS === undefined ? undefined : Number(process.env.WAE_E2E_WORKERS)
if (workers !== undefined && (!Number.isSafeInteger(workers) || workers < 1)) {
  throw new Error('WAE_E2E_WORKERS must be a positive integer')
}
const excludeProdSmokeRaw = process.env.WAE_E2E_EXCLUDE_PROD_SMOKE
if (excludeProdSmokeRaw !== undefined && excludeProdSmokeRaw !== '0' && excludeProdSmokeRaw !== '1') {
  throw new Error('WAE_E2E_EXCLUDE_PROD_SMOKE must be "0" or "1"')
}
const excludeProdSmoke = excludeProdSmokeRaw === '1'
const baseURL = `http://127.0.0.1:${port}`

export default defineConfig({
  testDir: './tests/e2e',
  testIgnore: excludeProdSmoke ? ['**/prod-bundle-smoke.spec.ts'] : undefined,
  fullyParallel: true,
  workers,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  // A retry supplies a diagnostic, not a passing release gate.
  failOnFlakyTests: Boolean(process.env.CI),
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: process.env.WAE_E2E_SCREENSHOTS === '1' ? 'on' : 'off',
    // Use the installed Edge/Chromium on a real desktop when explicitly selected.
    launchOptions: { executablePath: process.env.WAE_E2E_CHROMIUM_PATH || undefined },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: `npm run dev:web -- --host 127.0.0.1 --port ${port}`,
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
})
