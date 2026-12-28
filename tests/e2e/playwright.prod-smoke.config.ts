import path from 'node:path'
import { defineConfig, devices } from '@playwright/test'

const repoRoot = path.resolve(__dirname, '../..')
const port = Number(process.env.WAE_E2E_PORT ?? 24323)
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error('WAE_E2E_PORT must be a valid TCP port')
}

const workers = process.env.WAE_E2E_WORKERS === undefined ? undefined : Number(process.env.WAE_E2E_WORKERS)
if (workers !== undefined && (!Number.isSafeInteger(workers) || workers < 1)) {
  throw new Error('WAE_E2E_WORKERS must be a positive integer')
}

const baseURL = `http://127.0.0.1:${port}`
process.env.WAE_E2E_PROD_SERVER = '1'

export default defineConfig({
  testDir: '.',
  testMatch: ['prod-bundle-smoke.spec.ts'],
  fullyParallel: true,
  workers,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: Boolean(process.env.CI),
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: process.env.WAE_E2E_SCREENSHOTS === '1' ? 'on' : 'off',
    launchOptions: { executablePath: process.env.WAE_E2E_CHROMIUM_PATH || undefined },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: `node scripts/serve-prod-renderer.mjs --host 127.0.0.1 --port ${port}`,
    cwd: repoRoot,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 30_000,
  },
})
