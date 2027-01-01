import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import {
  canSendGift, openCommerceSession, fetchGiftContext, fetchSuperChatConfig, resolveCommerceAccount, submitGiftOrder, validateGiftSelection,
} from '../src/commerce-client.ts'

const desktop = readFileSync(new URL('../../desktop/src-tauri/src/desktop-api.js', import.meta.url), 'utf8')
const origin = 'http://127.0.0.1:5341/'

function workbench(href: string, frame = false) {
  const calls: string[] = []
  const location = new URL(href)
  const window = {
    location,
    openvupDDDesktopCommerce: { getGiftContext: () => { throw Error('test fixture leaked') } },
    __TAURI_INTERNALS__: {
      invoke: async (name: string, args: { operation: string, payload: Record<string, string> }) => {
        assert.equal(name, 'dd_commerce')
        calls.push(args.operation)
        return { ...args.payload, mode: 'bridge', items: [], tiers: [], balance: null }
      },
    },
  }
  Object.assign(window, { top: frame ? {} : window })
  runInNewContext(desktop, { window, location })
  return { calls, window }
}

test('production commerce ignores dev injection, frames and non-workbench locations, including lost bridges', async t => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const set = (window: unknown) => Object.defineProperty(globalThis, 'window', { configurable: true, value: window })
  t.after(() => {
    if (before) Object.defineProperty(globalThis, 'window', before)
    else Reflect.deleteProperty(globalThis, 'window')
  })
  for (const url of ['http://127.0.0.1:4173/', origin + '?view=danmaku', origin + '#wall',
    origin + 'fake.html', 'http://name@127.0.0.1:5341/', origin]) {
    const { window, calls } = workbench(url, url === origin)
    set(window)
    const session = openCommerceSession()
    assert.equal(session.mode, 'bridge')
    assert.equal(session.bridge, null, url)
    assert.equal(resolveCommerceAccount(false, null).signedIn, false)
    await assert.rejects(fetchGiftContext('100', '', session), /桌面主窗口/)
    assert.deepEqual(calls, [])
  }
  for (const path of ['', 'index.html']) {
    const { window, calls } = workbench(origin + path)
    set(window)
    const session = openCommerceSession()
    assert.equal(session.mode, 'bridge')
    assert.ok(session.bridge && Object.isFrozen(session.bridge))
    assert.equal(canSendGift(session), true)
    assert.equal(canSendGift({ mode: 'bridge', bridge: { sendGift: session.bridge.sendGift } }), false)
    assert.equal(canSendGift({ mode: 'bridge', bridge: { ...session.bridge, cancelGiftReview: undefined } }), false)
    await fetchGiftContext('100', '', session)
    await fetchSuperChatConfig('100', '20', session)
    await session.bridge.queryGiftOrder!('gift-test', '100', '20')
    await session.bridge.querySuperChatOrder!('sc-test', '100', '20')
    await session.bridge.openOfficialOrders!()
    assert.deepEqual(calls, ['gifts', 'tiers', 'giftReceipt', 'scReceipt', 'help'])
    set({})
    await assert.rejects(fetchGiftContext('100', '20', session), /连接已变化/)
    await assert.rejects(submitGiftOrder({ roomId: '100', accountUid: '20', clientRequestId: 'gift-test',
      giftId: '1', quantity: 1, expectedUnitPrice: 1, quoteVersion: 'example' },
      { roomName: '主播', gift: { id: '1', name: '花', unitPrice: 1, unitLabel: '电池',
        category: 'catalog', glyph: 'flower', quoteVersion: 'example' } }, session), /连接已变化/)
    assert.equal(calls.length, 5)
  }
})

test('gift checks use integer gold, preset quantities and both inventory and per-order caps', () => {
  const gift = { id: '12', name: '花', unitPrice: 0.29, priceGold: 29, unitLabel: '电池',
    quoteVersion: 'example', category: 'catalog' as const, glyph: 'flower' as const,
    maxQuantity: 8, allowCustomQuantity: false, quickQuantities: [1,3,6] }
  const params = { account: { uid: '1', name: '示例', signedIn: true }, roomPresent: true, roomRemovedAfterLock: false,
    quantity: 3, balance: 0.87, balanceUnit: '电池', gift }
  assert.deepEqual(validateGiftSelection(params), { ok: true, actualCost: 0.87, maxAllowedQty: 8 })
  assert.equal(validateGiftSelection({ ...params, quantity: 2 }).ok, false)
  assert.equal(validateGiftSelection({ ...params, gift: { ...gift, priceGold: 28 } }).ok, false)
  const bag = { ...gift, category: 'bag' as const, bagBatchId: '2', bagStock: 11, maxQuantity: 2, unitPrice: 0 }
  assert.equal(validateGiftSelection({ ...params, gift: bag }).maxAllowedQty, 2)
  assert.equal(validateGiftSelection({ ...params, gift: bag, quantity: 1, balance: null }).ok, true)
})
