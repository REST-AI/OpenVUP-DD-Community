import { defineConfig } from '@playwright/test'
import { availableParallelism } from 'node:os'

const baseURL = 'http://127.0.0.1:4173'
const selectedSpecs = process.argv.filter(argument => /(?:^|[\\/])[^\\/]+\.spec\.ts$/.test(argument))
const frameSensitive = /(?:^|[\\/])(?:control-panel-motion|studio-motion|hls-recovery|wall)(?:\.spec(?:\.ts)?)?$/
// A headed WSL compositor is shared by all workers. Keep painted-frame and
// high-load playback checks isolated, including a full or title-only run.
const serial = Boolean(process.env.DD_WEB_SCREENSHOT)
  || selectedSpecs.length === 0
  || process.argv.some(argument => frameSensitive.test(argument))
const reuseExistingServer = process.env.DD_E2E_REUSE_SERVER === '1'

export default defineConfig({
  testDir: './test',
  testMatch: '*.spec.ts',
  timeout: 45_000,
  fullyParallel: !serial,
  workers: serial ? 1 : Math.min(4, availableParallelism()),
  use: {
    channel: 'chrome',
    headless: process.env.DD_HEADLESS === '1',
    baseURL,
    viewport: { width: 1440, height: 1000 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'pnpm run dev --host 127.0.0.1 --port 4173 --strictPort',
    // On WSL an HTTP probe against a closed loopback port can hang before Vite starts.
    ...(reuseExistingServer ? { url: baseURL, reuseExistingServer } : {
      wait: { stdout: /Local:\s+http:\/\/127\.0\.0\.1:4173\// },
    }),
  },
})
