import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const read = path => readFileSync(new URL('../src-tauri/' + path, import.meta.url), 'utf8')

function bridge(url, topLevel = true) {
  const calls = []
  const window = {
    __TAURI_INTERNALS__: {
      invoke: async (method, args) => {
        calls.push([method, { ...args }])
        return true
      },
    },
  }
  window.top = topLevel ? window : {}
  runInNewContext(read('src/window-api.js'), { window, location: new URL(url) })
  return { window, calls }
}

test('only top-level loopback workbenches receive the caption bridge', async () => {
  for (const url of [
    'about:blank', 'https://openvup.app/', 'http://localhost:5341/',
    'http://127.0.0.1:4173/', 'https://127.0.0.1:5341/', 'http://other@127.0.0.1:5341/',
    'http://127.0.0.1:5341/preview.html',
  ]) assert.equal(bridge(url).window.openvupDDWindow, undefined, url)
  for (const path of ['/', '/index.html', '/?view=danmaku&mode=events']) {
    const url = 'http://127.0.0.1:5341' + path
    assert.equal(bridge(url, false).window.openvupDDWindow, undefined)
    const { window, calls } = bridge(url)
    const descriptor = Object.getOwnPropertyDescriptor(window, 'openvupDDWindow')
    assert.equal(descriptor.writable, false)
    assert.equal(descriptor.configurable, false)
    assert.equal(window.openvupDDDesktopAccount, undefined)
    assert.equal(await window.openvupDDWindow('attach', 'other'), true)
    assert.deepEqual(calls, [['dd_window_action', { action: 'attach' }]])
  }
})

test('Windows caption permissions are separate from account and update access', () => {
  const capability = JSON.parse(read('capabilities/desktop-window.json'))
  const config = JSON.parse(read('tauri.conf.json'))
  assert.ok(config.app.security.capabilities.includes(capability.identifier))
  assert.deepEqual(capability.platforms, ['windows'])
  assert.deepEqual(capability.windows, ['main', 'danmaku-wall'])
  assert.equal(capability.local, false)
  assert.deepEqual(capability.remote.urls, ['http://127.0.0.1:5341'])
  assert.deepEqual(capability.permissions, ['allow-dd-window-action'])
  assert.deepEqual(JSON.parse(read('capabilities/desktop-workbench.json')).windows, ['main'])
})

test('Windows setup and uninstall use the same icon as the application', () => {
  const { bundle } = JSON.parse(read('tauri.conf.json'))
  const icon = bundle.icon.find(path => path.endsWith('.ico'))
  assert.ok(icon)
  assert.equal(bundle.windows.nsis.installerIcon, icon)
  assert.equal(bundle.windows.nsis.uninstallerIcon, icon)
})
