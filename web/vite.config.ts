import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import solid from '@solidjs/vite-plugin'
import { asrGateway } from './server/asr/gateway.ts'
import { danmakuFeed } from './server/live-feed.ts'

const solidSources = /[/\\](?:src|node_modules[/\\](?:@ui-sdk[/\\]solid|@lucide[/\\]solid))[/\\]/
const webPackage = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { version?: unknown }
const webVersion = typeof webPackage.version === 'string' && webPackage.version.trim()
  ? webPackage.version.trim()
  : '0.0.0'

export default defineConfig({
  base: './',
  define: {
    __DD_WEB_VERSION__: JSON.stringify(webVersion),
  },
  plugins: [
    solid({ include: solidSources }),
    danmakuFeed(),
    asrGateway(),
  ],
  optimizeDeps: {
    include: ['@echogarden/fvad-wasm'],
    exclude: ['@ui-sdk/core', '@ui-sdk/solid', '@lucide/solid'],
  },
})
