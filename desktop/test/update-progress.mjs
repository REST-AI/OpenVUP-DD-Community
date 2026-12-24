import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const file = path => new URL('../src-tauri/' + path, import.meta.url)
const read = path => readFileSync(file(path), 'utf8')

function bridge(url, topLevel = true) {
  const requests = []
  const window = {
    __TAURI_INTERNALS__: {
      invoke: async (name, args) => {
        requests.push([name, args && { ...args }])
        return name === 'dd_update_snapshot' ? { id: 'offer-id', phase: 'offer' } : true
      },
    },
  }
  window.top = topLevel ? window : {}
  runInNewContext(read('src/desktop-api.js'), { window, location: new URL(url) })
  return { api: window.openvupDDUpdate, window, requests }
}

test('only the workbench top-level root and index receive the update bridge', async () => {
  for (const url of [
    'about:blank', 'https://openvup.app/', 'http://localhost:5341/',
    'http://127.0.0.1:4173/', 'http://127.0.0.1:5341/preview.html', 'http://other@127.0.0.1:5341/',
    'http://127.0.0.1:5341/?view=danmaku', 'http://127.0.0.1:5341/index.html#wall',
  ]) {
    assert.equal(bridge(url).api, undefined, url)
  }
  for (const path of ['/', '/index.html']) {
    const url = 'http://127.0.0.1:5341' + path
    assert.equal(bridge(url, false).api, undefined)
    const { api, window, requests } = bridge(url)
    assert.deepEqual(Object.keys(api).sort(), ['respond', 'snapshot'])
    assert.equal(Object.isFrozen(api), true)
    const descriptor = Object.getOwnPropertyDescriptor(window, 'openvupDDUpdate')
    assert.equal(descriptor.writable, false)
    assert.equal(descriptor.configurable, false)
    assert.equal(typeof window.openvupDDDesktopAccount.authorize, 'function')
    assert.equal(typeof window.openvupDDClips, 'function')
    const { id } = await api.snapshot()
    assert.equal(await api.respond(id, 'accept'), true)
    assert.deepEqual(requests, [
      ['dd_update_snapshot', undefined],
      ['dd_update_respond', { id: 'offer-id', action: 'accept' }],
    ])
  }
})

function ready({ loading = false, mounted = true, inert = false, dialogs = [], bridge = true } = {}) {
  const root = { childElementCount: Number(mounted), inert }
  const portal = {
    querySelectorAll(selector) {
      assert.match(selector, /\[role="dialog"\]/)
      return dialogs.map(name => ({ classList: { contains: cls => cls === name } }))
    },
  }
  const document = {
    readyState: loading ? 'loading' : 'complete',
    getElementById: id => ({ root, 'dd-modal-root': portal })[id],
  }
  const window = bridge ? { openvupDDUpdate: { snapshot() {} } } : {}
  return runInNewContext(read('src/update/workbench-ready.js'), { window, document })
}

test('a loading or unrelated page is not available to the updater', () => {
  assert.equal(ready({ loading: true }), false)
  assert.equal(ready({ mounted: false }), false)
  assert.equal(ready({ bridge: false }), false)
})

test('the update modal never waits on itself and still protects overlapping dialogs', () => {
  assert.equal(ready(), true)
  assert.equal(ready({ inert: true }), false)
  assert.equal(ready({ inert: true, dialogs: ['update-dialog'] }), true)
  assert.equal(ready({ inert: true, dialogs: ['feedback-dialog'] }), false)
  assert.equal(ready({ inert: true, dialogs: ['update-dialog', 'feedback-dialog'] }), false)
  assert.equal(ready({ dialogs: ['account-picker-dialog'] }), false)
})

test('only main can answer prompts and no webview has updater or installer plugin permissions', () => {
  const config = JSON.parse(read('tauri.conf.json'))
  const allowed = []
  for (const name of config.app.security.capabilities) {
    const capability = JSON.parse(read('capabilities/' + name + '.json'))
    for (const permission of capability.permissions) {
      const id = typeof permission === 'string' ? permission : permission.identifier
      assert.doesNotMatch(id, /^(updater|shell|process):/)
      if (!id.startsWith('allow-dd-update-')) continue
      assert.deepEqual(capability.windows, ['main'])
      assert.equal(capability.local, false)
      assert.deepEqual(capability.remote.urls, ['http://127.0.0.1:5341'])
      allowed.push(id)
    }
  }
  assert.deepEqual(allowed.sort(), ['allow-dd-update-respond', 'allow-dd-update-snapshot'])
  assert.equal(config.plugins.updater.windows.installMode, 'quiet')
  assert.match(read('src/update.rs'), /\.restart_after_install\(true\)/)
  assert.doesNotMatch(read('src/update.rs') + read('src/update/progress.rs'), /WebviewWindowBuilder|\.dialog\(\)|MessageDialog/)
  assert.equal(existsSync(file('fallback/update.html')), false)
  assert.equal(existsSync(file('fallback/update.js')), false)
})
