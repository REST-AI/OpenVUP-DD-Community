import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const read = path => readFileSync(new URL('../src-tauri/' + path, import.meta.url), 'utf8')

test('only the bundled gift and SC review window may answer a payment question', () => {
  const capabilities = JSON.parse(read('tauri.conf.json')).app.security.capabilities
    .map(name => JSON.parse(read('capabilities/' + name + '.json')))
  const reviewers = capabilities.filter(cap => cap.permissions.includes('allow-dd-sc-review'))
  assert.equal(reviewers.length, 1)
  const [review] = reviewers
  assert.equal(review.local, true)
  assert.equal(review.remote, undefined)
  assert.deepEqual(review.windows, ['sc-review-*'])
  assert.deepEqual(review.permissions, ['allow-dd-sc-review'])
  const payers = capabilities.filter(cap => cap.permissions.includes('allow-dd-commerce'))
  assert.equal(payers.length, 1)
  assert.equal(payers[0].local, false)
  assert.deepEqual(payers[0].remote.urls, ['http://127.0.0.1:5341'])
  assert.deepEqual(payers[0].windows, ['main'])
})

test('the workbench can start and cancel reviews but receives no approval command', async () => {
  const calls = []
  function commerce(url, frame = false) {
    const window = {
      __TAURI_INTERNALS__: {
        async invoke(command, args) { calls.push([command, args.operation, { ...args.payload }]) },
      },
    }
    window.top = frame ? {} : window
    const document = { documentElement: { dataset: { theme: 'light' } } }
    runInNewContext(read('src/desktop-api.js'), { window, document, location: new URL(url) })
    return window.openvupDDDesktopAccount?.commerce
  }
  const home = 'http://127.0.0.1:5341/'
  assert.equal(commerce(home, true), undefined)
  for (const url of ['tauri://localhost/sc-review.html', 'http://tauri.localhost/sc-review.html',
    home + 'index.html?view=danmaku', home + 'sc-review.html', home + '#other']) {
    assert.equal(commerce(url), undefined)
  }
  const bridge = commerce(home)
  assert.ok(Object.isFrozen(bridge))
  assert.deepEqual(Object.keys(bridge).filter(key => /review|approve/i.test(key)).sort(),
    ['cancelGiftReview', 'cancelSuperChatReview', 'reviewGift', 'reviewSuperChat'])
  const request = { clientRequestId: 'sc-example', text: '模拟输入', quoteVersion: 'old.0' }
  await bridge.reviewSuperChat(request)
  await bridge.cancelSuperChatReview(request.clientRequestId)
  const gift = { clientRequestId: 'gift-example', quantity: 3, quoteVersion: 'old.1' }
  await bridge.reviewGift(gift)
  await bridge.cancelGiftReview(gift.clientRequestId)
  assert.deepEqual(calls, [
    ['dd_commerce', 'reviewSuperChat', { ...request, reviewTheme: 'light' }],
    ['dd_commerce', 'cancelSuperChatReview', { clientRequestId: 'sc-example' }],
    ['dd_commerce', 'reviewGift', { ...gift, reviewTheme: 'light' }],
    ['dd_commerce', 'cancelGiftReview', { clientRequestId: 'gift-example' }],
  ])
})

test('inline payment only forwards the current trusted control once', async () => {
  const calls = []
  let capture
  const window = {
    addEventListener(name, fn, capturing) {
      assert.equal(name, 'click')
      assert.equal(capturing, true)
      capture = fn
    },
    __TAURI_INTERNALS__: { async invoke(_, args) { calls.push(args.control) } },
  }
  window.top = window
  const controls = { 'gift-send-btn': 'low', 'gift-confirm-armed-btn': 'high', 'sc-commit-btn': 'sc' }
  const script = read('src/desktop-api.js').replace('/*DD_CONTROLS*/{}', JSON.stringify(controls))
  runInNewContext(script, { window, document: { hasFocus: () => true }, location: new URL('http://127.0.0.1:5341/') })
  const bridge = window.openvupDDDesktopAccount.commerce
  const request = { clientRequestId: 'gift-test', roomId: '1', accountUid: '2' }
  function activate(testid, isTrusted = true, eventPhase = 3) {
    capture({ isTrusted, eventPhase, detail: 1, target: { closest: () => ({ dataset: { testid } }) } })
  }
  for (const args of [['gift-send-btn', false], ['other'], ['gift-send-btn', true, 0]]) {
    activate(...args)
    assert.ok((await bridge.sendGift(request)).notSubmitted)
  }
  activate('gift-send-btn')
  await bridge.sendGift(request)
  assert.ok((await bridge.sendGift(request)).notSubmitted)
  activate('gift-confirm-armed-btn')
  await bridge.sendGift(request)
  activate('sc-arm-btn')
  assert.ok((await bridge.sendSuperChat(request)).notSubmitted)
  activate('sc-commit-btn')
  await bridge.sendSuperChat(request)
  assert.deepEqual(calls, ['low', 'high', 'sc'])
})
