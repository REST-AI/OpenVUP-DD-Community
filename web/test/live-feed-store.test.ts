import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { formatGiftText, parseLiveGift } from '../src/live-danmaku.ts'
import { buildActiveSuperChatStack } from '../src/superchat-stack.ts'
import { connectionSummary, emptyFeed, emptyGiftFeed, LiveFeedStore } from '../src/live-feed-store.ts'

class MockEventSource extends EventTarget {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSED = 2
  readonly url: string
  readyState = MockEventSource.OPEN
  closed = false
  onopen: ((event: Event) => void) | null = null
  onerror: ((event: Event) => void) | null = null

  constructor(url: string) {
    super()
    this.url = url
  }

  close() {
    this.closed = true
    this.readyState = MockEventSource.CLOSED
  }

  emit(type: string, data: unknown) {
    const payload = typeof data === 'string' ? data : JSON.stringify(data)
    this.dispatchEvent(new MessageEvent(type, { data: payload }))
  }
}

type ScheduledTimer = { id: number; at: number; fn: () => void; interval?: number }

function installBrowserEnv(t: TestContext) {
  const sources: MockEventSource[] = []
  let now = 1_760_000_000_000
  let nextTimerId = 1
  const timers = new Map<number, ScheduledTimer>()
  const windowTarget = new EventTarget()
  const documentTarget = new EventTarget()
  let hidden = false
  let onLine = true

  const setTimeoutStub = (fn: () => void, ms = 0) => {
    const id = nextTimerId++
    timers.set(id, { id, at: now + Math.max(0, ms), fn })
    return id
  }
  const clearTimeoutStub = (id?: number) => {
    if (id !== undefined) timers.delete(id)
  }
  const setIntervalStub = (fn: () => void, ms = 0) => {
    const id = nextTimerId++
    timers.set(id, { id, at: now + Math.max(1, ms), fn, interval: Math.max(1, ms) })
    return id
  }

  const mockWindow = {
    setTimeout: setTimeoutStub,
    clearTimeout: clearTimeoutStub,
    setInterval: setIntervalStub,
    clearInterval: clearTimeoutStub,
    addEventListener: windowTarget.addEventListener.bind(windowTarget),
    removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
    dispatchEvent: windowTarget.dispatchEvent.bind(windowTarget),
  }
  const mockDocument = {
    get hidden() { return hidden },
    addEventListener: documentTarget.addEventListener.bind(documentTarget),
    removeEventListener: documentTarget.removeEventListener.bind(documentTarget),
    dispatchEvent: documentTarget.dispatchEvent.bind(documentTarget),
  }
  const mockNavigator = {
    get onLine() { return onLine },
  }

  class TrackedEventSource extends MockEventSource {
    constructor(url: string) {
      super(url)
      sources.push(this)
    }
  }

  const descriptors = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    EventSource: Object.getOwnPropertyDescriptor(globalThis, 'EventSource'),
  }
  const originalDateNow = Date.now

  Object.defineProperty(globalThis, 'window', { configurable: true, value: mockWindow })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: mockDocument })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: mockNavigator })
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: TrackedEventSource })
  Date.now = () => now

  const cleanups: Array<() => void> = []
  t.after(() => {
    for (const fn of cleanups.reverse()) fn()
    Date.now = originalDateNow
    for (const [key, desc] of Object.entries(descriptors)) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  function advance(ms: number) {
    const target = now + ms
    while (true) {
      let earliest: ScheduledTimer | undefined
      for (const timer of timers.values()) {
        if (timer.at <= target && (!earliest || timer.at < earliest.at || (timer.at === earliest.at && timer.id < earliest.id))) {
          earliest = timer
        }
      }
      if (!earliest) break
      now = earliest.at
      if (earliest.interval !== undefined) {
        earliest.at = now + earliest.interval
      } else {
        timers.delete(earliest.id)
      }
      earliest.fn()
    }
    now = target
  }

  return {
    sources,
    timers,
    advance,
    now: () => now,
    createStore() {
      const store = new LiveFeedStore()
      cleanups.push(() => store.dispose())
      return store
    },
    setHidden(value: boolean) { hidden = value },
    setOnLine(value: boolean) { onLine = value },
    dispatchVisibility() { documentTarget.dispatchEvent(new Event('visibilitychange')) },
  }
}

test('parseLiveGift validates fields, clamps bounds, and strips unknown payment fields', () => {
  const allowed = new Set(['1001', '1002'])
  const valid = parseLiveGift({
    id: ' g-1 ',
    roomId: '1001',
    occurredAt: 1_760_000_000_000,
    giftName: '  ' + '小花花'.repeat(60) + '  ',
    quantity: 3,
    giftId: ' 31036 ',
    sender: '  ' + '观众'.repeat(40) + '  ',
    amount: 999,
    price: 500,
  }, allowed)
  assert.ok(valid)
  assert.equal(valid.id, 'g-1')
  assert.equal(valid.roomId, '1001')
  assert.equal(valid.giftName.length, 128)
  assert.equal(valid.quantity, 3)
  assert.equal(valid.giftId, '31036')
  assert.equal(valid.sender?.length, 64)
  assert.equal('amount' in valid, false)
  assert.equal('price' in valid, false)
  assert.equal(formatGiftText({ giftName: '小花花', quantity: 3 }), '送出 小花花 ×3')

  const minimal = parseLiveGift({
    id: 'g-2',
    roomId: '1002',
    occurredAt: 0,
    giftName: '粉丝团灯牌',
    quantity: 1,
    giftId: 'x'.repeat(65),
    sender: '   ',
  }, allowed)
  assert.deepEqual(minimal, {
    giftPaymentUnknown: true,
    id: 'g-2',
    roomId: '1002',
    occurredAt: 0,
    giftName: '粉丝团灯牌',
    quantity: 1,
  })

  const maxTimestamp = parseLiveGift({
    id: 'g-max-ts',
    roomId: '1001',
    occurredAt: 8_640_000_000_000_000,
    giftName: '边界礼物',
    quantity: 1,
  }, allowed)
  assert.ok(maxTimestamp)
  assert.doesNotThrow(() => new Date(maxTimestamp.occurredAt).toISOString())

  for (const invalid of [
    null,
    [],
    { id: '', roomId: '1001', occurredAt: 1, giftName: '花', quantity: 1 },
    { id: 'x'.repeat(129), roomId: '1001', occurredAt: 1, giftName: '花', quantity: 1 },
    { id: 'g-3', roomId: '9999', occurredAt: 1, giftName: '花', quantity: 1 },
    { id: 'g-4', roomId: '1001', occurredAt: -1, giftName: '花', quantity: 1 },
    { id: 'g-5', roomId: '1001', occurredAt: Number.NaN, giftName: '花', quantity: 1 },
    { id: 'g-5b', roomId: '1001', occurredAt: 8_640_000_000_000_001, giftName: '花', quantity: 1 },
    { id: 'g-5c', roomId: '1001', occurredAt: 1e20, giftName: '花', quantity: 1 },
    { id: 'g-6', roomId: '1001', occurredAt: 1, giftName: '   ', quantity: 1 },
    { id: 'g-7', roomId: '1001', occurredAt: 1, giftName: '花', quantity: 0 },
    { id: 'g-8', roomId: '1001', occurredAt: 1, giftName: '花', quantity: -2 },
    { id: 'g-9', roomId: '1001', occurredAt: 1, giftName: '花', quantity: 1.5 },
    { id: 'g-10', roomId: '1001', occurredAt: 1, giftName: '花', quantity: Number.MAX_SAFE_INTEGER + 1 },
    { id: 'g-11', roomId: '1001', occurredAt: 1, giftName: '花', quantity: '2' },
  ]) {
    assert.equal(parseLiveGift(invalid, allowed), undefined)
  }
})

test('first event after idle is immediately visible and a danmaku-batch commits atomically in one notification', t => {
  const env = installBrowserEnv(t)
  const store = env.createStore()

  store.setParams('1001,1002')
  let notifications = 0
  store.subscribe(() => { notifications++ })
  const [source] = env.sources
  assert.ok(source)

  // Idle -> single danmaku commits immediately with zero timer wait.
  source.emit('danmaku', { id: 'dm-1', roomId: '1001', text: '首条安静弹幕', occurredAt: env.now() })
  assert.equal(notifications, 1)
  assert.equal(store.getSnapshot().feed.total, 1)
  assert.deepEqual(store.getSnapshot().feed.messages.map(m => m.id), ['dm-1'])

  // Cooldown expires quietly without triggering an extra notification.
  env.advance(16)
  assert.equal(notifications, 1)

  // Idle again -> whole danmaku-batch enters the exact same single round (never splits first item).
  const batch = Array.from({ length: 12 }, (_, index) => ({
    id: `batch-${index}`,
    roomId: index % 2 === 0 ? '1001' : '1002',
    text: `批量第 ${index + 1} 条`,
    occurredAt: env.now() + index,
  }))
  source.emit('danmaku-batch', batch)
  assert.equal(notifications, 2)
  assert.equal(store.getSnapshot().feed.total, 13)
  assert.equal(store.getSnapshot().feed.counts['1001'], 7)
  assert.equal(store.getSnapshot().feed.counts['1002'], 6)

  // Cooldown expires quietly again -> idle gift commits immediately.
  env.advance(16)
  assert.equal(notifications, 2)
  source.emit('gift', {
    id: 'gift-1',
    roomId: '1002',
    occurredAt: env.now(),
    giftName: '小花花',
    quantity: 2,
    sender: '观众乙',
  })
  assert.equal(notifications, 3)
  assert.equal(store.getSnapshot().gifts.total, 1)
  assert.equal(store.getSnapshot().gifts.items[0]?.giftName, '小花花')
})

test('coalesces busy cross-task bursts within 16ms and keeps quiet room snapshots referentially stable', t => {
  const env = installBrowserEnv(t)
  const store = env.createStore()

  store.setParams('1001,1002,1003')
  const [source] = env.sources

  // Seed quiet room 1001 with one danmaku and one gift, then let store return to idle.
  source.emit('danmaku', { id: 'q-dm-1', roomId: '1001', text: '安静弹幕', occurredAt: env.now() })
  env.advance(16)
  source.emit('gift', { id: 'q-gift-1', roomId: '1001', occurredAt: env.now(), giftName: '灯牌', quantity: 1 })
  env.advance(16)

  const quietDanmakuBefore = store.getSnapshot().feed.byRoom['1001']
  const quietGiftBefore = store.getSnapshot().gifts.byRoom['1001']
  const untouchedGiftFeedBefore = store.getSnapshot().gifts
  assert.ok(quietDanmakuBefore)
  assert.ok(quietGiftBefore)
  assert.equal(store.getSnapshot().feed.byRoom['1003'], undefined)

  let notifications = 0
  store.subscribe(() => { notifications++ })

  // 40 busy events across room 1002 within 10ms: leading commit (1) + single coalesced trailing flush (1) = 2.
  for (let i = 0; i < 40; i++) {
    source.emit('danmaku', { id: `busy-${i}`, roomId: '1002', text: `忙房 ${i}`, occurredAt: env.now() })
    if (i < 10) env.advance(1)
  }
  assert.equal(notifications, 1)
  assert.equal(store.getSnapshot().feed.counts['1002'], 1)

  env.advance(6)
  assert.equal(notifications, 2)
  assert.equal(store.getSnapshot().feed.counts['1002'], 40)
  assert.equal(store.getSnapshot().feed.byRoom['1001'], quietDanmakuBefore)
  assert.equal(store.getSnapshot().feed.byRoom['1003'], undefined)
  assert.equal(store.getSnapshot().gifts, untouchedGiftFeedBefore)

  // Now send a gift to room 1002 after idle: feed snapshot reference and quiet room gift reference remain unchanged.
  env.advance(16)
  const feedBeforeGift = store.getSnapshot().feed
  source.emit('gift', { id: 'busy-gift-1', roomId: '1002', occurredAt: env.now(), giftName: '玫瑰', quantity: 5 })
  assert.equal(store.getSnapshot().feed, feedBeforeGift)
  assert.equal(store.getSnapshot().gifts.byRoom['1001'], quietGiftBefore)
  assert.equal(store.getSnapshot().gifts.byRoom['1002']?.total, 1)
})

test('isolates gifts from ordinary danmaku counts and Super Chats, deduplicates by id, and bounds floods', t => {
  const env = installBrowserEnv(t)
  const store = env.createStore()

  store.setParams('1001,1002')
  const [source] = env.sources
  let superChatNotifies = 0
  store.subscribeSuperChats(() => { superChatNotifies++ })

  source.emit('danmaku', { id: 'dm-1001', roomId: '1001', text: '安静房普通弹幕', occurredAt: env.now() })
  source.emit('danmaku', { id: 'dm-1002', roomId: '1002', text: '忙碌房普通弹幕', occurredAt: env.now() })
  env.advance(16)

  // Invalid / unsubscribed / malformed gifts produce zero state changes.
  let listenerCalls = 0
  store.subscribe(() => { listenerCalls++ })
  source.emit('gift', '{not json')
  source.emit('gift', { id: 'bad-room', roomId: '9999', occurredAt: env.now(), giftName: '花', quantity: 1 })
  source.emit('gift', { id: 'bad-qty', roomId: '1001', occurredAt: env.now(), giftName: '花', quantity: 0 })
  source.emit('gift', { id: 'bad-name', roomId: '1001', occurredAt: env.now(), giftName: '  ', quantity: 2 })
  assert.equal(listenerCalls, 0)
  assert.equal(store.getSnapshot().gifts.total, 0)

  // Valid gift in quiet room 1001 + duplicate id + second distinct id with same giftName.
  source.emit('gift', {
    id: 'gift-1001-a', roomId: '1001', occurredAt: env.now(), giftName: '小花花', quantity: 3, giftId: '31036', sender: '甲', amount: 88,
  })
  source.emit('gift', {
    id: 'gift-1001-a', roomId: '1001', occurredAt: env.now(), giftName: '小花花', quantity: 3, giftId: '31036', sender: '甲',
  })
  source.emit('gift', {
    id: 'gift-1001-b', roomId: '1001', occurredAt: env.now() + 1, giftName: '小花花', quantity: 1, sender: '甲',
  })
  env.advance(16)

  const afterQuietGifts = store.getSnapshot()
  assert.equal(afterQuietGifts.gifts.total, 2)
  assert.equal(afterQuietGifts.gifts.counts['1001'], 2)
  assert.equal('amount' in afterQuietGifts.gifts.items[0], false)
  assert.equal(afterQuietGifts.feed.total, 2)
  assert.deepEqual(afterQuietGifts.feed.counts, { '1001': 1, '1002': 1 })
  assert.equal(afterQuietGifts.superChats.length, 0)
  assert.equal(superChatNotifies, 0)

  // Gift flood (550 gifts in busy room 1002) stays bounded and never evicts quiet room 1001 or ordinary danmaku.
  for (let i = 0; i < 550; i++) {
    source.emit('gift', {
      id: `flood-gift-${i}`,
      roomId: '1002',
      occurredAt: env.now() + i,
      giftName: '辣条',
      quantity: 1,
    })
  }
  env.advance(16)

  const afterFlood = store.getSnapshot()
  assert.equal(afterFlood.gifts.total, 552)
  assert.equal(afterFlood.gifts.items.length, 200)
  assert.equal(afterFlood.gifts.byRoom['1002']?.items.length, 200)
  assert.equal(afterFlood.gifts.byRoom['1001']?.items.length, 2)
  assert.deepEqual(afterFlood.gifts.byRoom['1001']?.items.map(g => g.id), ['gift-1001-b', 'gift-1001-a'])
  assert.deepEqual(afterFlood.feed.counts, { '1001': 1, '1002': 1 })
  assert.deepEqual(afterFlood.feed.byRoom['1001']?.messages.map(m => m.id), ['dm-1001'])
  assert.deepEqual(afterFlood.feed.byRoom['1002']?.messages.map(m => m.id), ['dm-1002'])
  assert.equal(afterFlood.superChats.length, 0)
  assert.equal(superChatNotifies, 0)

  // Super Chat dedup and semantics remain intact.
  source.emit('superchat', { id: 'sc:1001:1', roomId: '1001', text: '稳健SC', amount: 30, occurredAt: env.now() })
  source.emit('superchat', { id: 'sc:1001:1', roomId: '1001', text: '稳健SC', amount: 30, occurredAt: env.now() })
  source.emit('superchat', { id: 'sc:1001:bad', roomId: '1001', text: '无效SC', amount: 0, occurredAt: env.now() })
  env.advance(16)
  assert.equal(superChatNotifies, 1)
  assert.equal(store.getSnapshot().superChats.length, 1)
  assert.equal(store.getSnapshot().superChats[0]?.id, 'sc:1001:1')
  assert.deepEqual(store.getSnapshot().feed.counts, { '1001': 1, '1002': 1 })
})

test('cleans up pending coalesced flushes on disconnect, room switch, dispose, and stale reconnect', t => {
  const env = installBrowserEnv(t)
  const store = env.createStore()

  store.setParams('1001,1002', 'user-a')
  const firstSource = env.sources[0]
  assert.ok(firstSource)

  // Receive idle danmaku + SC + gift, then queue a busy gift inside the 16ms cooldown.
  firstSource.emit('danmaku', { id: 'dm-1', roomId: '1001', text: '第一条', occurredAt: env.now() })
  firstSource.emit('superchat', { id: 'sc:1001:1', roomId: '1001', text: 'SC1', amount: 50, occurredAt: env.now() })
  firstSource.emit('superchat', { id: 'sc:1002:1', roomId: '1002', text: 'SC2', amount: 30, occurredAt: env.now() })
  firstSource.emit('gift', { id: 'gift-pending', roomId: '1001', occurredAt: env.now(), giftName: '应援棒', quantity: 1 })
  assert.equal(store.getSnapshot().gifts.total, 0)

  // Stale reconnect after 50s inactivity replaces EventSource and ignores old source events while keeping dedup.
  env.advance(16)
  assert.equal(store.getSnapshot().gifts.total, 1)
  env.advance(50_000)
  assert.equal(env.sources.length, 2)
  assert.equal(firstSource.closed, true)
  const secondSource = env.sources[1]
  firstSource.emit('gift', { id: 'stale-gift', roomId: '1001', occurredAt: env.now(), giftName: '旧连接礼物', quantity: 1 })
  assert.equal(store.getSnapshot().gifts.total, 1)
  // Duplicate gift replayed on reconnected EventSource is deduplicated.
  secondSource.emit('gift', { id: 'gift-pending', roomId: '1001', occurredAt: env.now(), giftName: '应援棒', quantity: 1 })
  assert.equal(store.getSnapshot().gifts.total, 1)

  // Switching rooms resets feed & gifts, filters superChats to remaining rooms, and drops old pending timers.
  secondSource.emit('gift', { id: 'gift-before-switch', roomId: '1002', occurredAt: env.now(), giftName: '切换前', quantity: 1 })
  secondSource.emit('gift', { id: 'gift-queued-during-busy', roomId: '1002', occurredAt: env.now(), giftName: '排队中', quantity: 1 })
  store.setParams('1001', 'user-a')
  assert.equal(secondSource.closed, true)
  assert.equal(store.getSnapshot().feed, emptyFeed)
  assert.equal(store.getSnapshot().gifts, emptyGiftFeed)
  assert.deepEqual(store.getSnapshot().superChats.map(s => s.id), ['sc:1001:1'])
  env.advance(32)
  assert.equal(store.getSnapshot().gifts.total, 0)

  // Disconnect clears feed & gifts; identity change also clears superChats.
  const thirdSource = env.sources[2]
  thirdSource.emit('gift', { id: 'gift-1001', roomId: '1001', occurredAt: env.now(), giftName: '星星', quantity: 2 })
  assert.equal(store.getSnapshot().gifts.total, 1)
  store.setParams('', 'user-b')
  assert.equal(thirdSource.closed, true)
  assert.equal(store.getSnapshot().feed, emptyFeed)
  assert.equal(store.getSnapshot().gifts, emptyGiftFeed)
  assert.deepEqual(store.getSnapshot().superChats, [])

  // Dispose stops timers and ignores late source events.
  store.setParams('1001', 'user-b')
  const fourthSource = env.sources[3]
  fourthSource.emit('danmaku', { id: 'dm-live', roomId: '1001', text: '在线', occurredAt: env.now() })
  fourthSource.emit('gift', { id: 'gift-after-busy', roomId: '1001', occurredAt: env.now(), giftName: '待刷礼物', quantity: 1 })
  store.dispose()
  assert.equal(fourthSource.closed, true)
  fourthSource.emit('gift', { id: 'gift-late', roomId: '1001', occurredAt: env.now(), giftName: '晚到礼物', quantity: 1 })
  env.advance(60_000)
  assert.equal(store.getSnapshot().gifts.total, 0)
  assert.equal(env.timers.size, 0)
})

test('replayed Super Chats merge timing without new cards, history entries, counts, or resets', t => {
  const env = installBrowserEnv(t)
  const store = env.createStore()
  store.setParams('1001,1002')
  const [source] = env.sources
  let scNotifies = 0
  store.subscribeSuperChats(() => { scNotifies++ })
  const at = env.now()
  const base = { id: 'sc:1', roomId: '1001', text: '首条', amount: 100, sender: '甲' }

  // Unrecoverable first: history only, can't pin; then replays with relative (ignored text) and real times.
  source.emit('superchat', { ...base, occurredAt: at, timingUnavailable: true })
  env.advance(16)
  assert.equal(store.getSnapshot().superChats.length, 1)
  assert.equal(store.getSnapshot().superChats[0].timingUnavailable, true)

  source.emit('superchat', { ...base, text: '改写', sender: '乙', amount: 5, occurredAt: at + 1, expiresAt: at + 60_000, durationUnknown: true })
  env.advance(16)
  let snap = store.getSnapshot()
  assert.equal(snap.superChats.length, 1)
  assert.equal(snap.superChats[0].text, '首条')
  assert.equal(snap.superChats[0].sender, '甲')
  assert.equal(snap.superChats[0].amount, 100)
  assert.equal(snap.superChats[0].timingUnavailable, undefined)
  assert.equal(snap.superChats[0].expiresAt, at + 60_000)

  // Complete start/end beats deadline-only; relative/unknown replays cannot degrade it.
  source.emit('superchat', { ...base, occurredAt: at, expiresAt: at + 90_000 })
  env.advance(16)
  source.emit('superchat', { ...base, occurredAt: at + 5, timingUnavailable: true })
  source.emit('superchat', { ...base, occurredAt: at + 5, durationSec: 30 })
  source.emit('superchat', { ...base, occurredAt: at, expiresAt: at + 90_000 })
  env.advance(16)
  const settled = store.getSnapshot()
  assert.equal(settled.superChats[0].expiresAt, at + 90_000)
  assert.equal(settled.superChats[0].durationUnknown, undefined)
  const notifiesBeforeIdentical = scNotifies
  const identical = store.getSnapshot()

  // Identical replay is a no-op: same snapshot object, no notification.
  source.emit('superchat', { ...base, occurredAt: at, expiresAt: at + 90_000 })
  env.advance(16)
  assert.equal(store.getSnapshot(), identical)
  assert.equal(scNotifies, notifiesBeforeIdentical)

  // Trusted already-expired correction replaces the deadline in card and history.
  source.emit('superchat', { ...base, occurredAt: at, expiresAt: at - 1 })
  env.advance(16)
  snap = store.getSnapshot()
  assert.equal(snap.superChats.length, 1)
  assert.equal(snap.superChats[0].expiresAt, at - 1)
  assert.equal((snap.feed.messages[0] as typeof snap.superChats[0]).expiresAt, at - 1)

  // History keeps exactly one raw entry everywhere; no ordinary-danmaku counts.
  assert.equal(snap.feed.total, 1)
  assert.equal(snap.feed.messages.length, 1)
  assert.equal(snap.feed.messages[0].text, '首条')
  assert.equal(snap.feed.byRoom['1001']?.total, 1)
  assert.deepEqual(snap.feed.counts, {})
})

test('Super Chat relative fallback is kept first; retained cards survive setParams and replays do not duplicate', t => {
  const env = installBrowserEnv(t)
  const store = env.createStore()
  store.setParams('1001,1002', 'u')
  const at = env.now()
  env.sources[0].emit('superchat', { id: 'sc:rel', roomId: '1001', text: 'a', amount: 30, occurredAt: at, durationSec: 60 })
  env.sources[0].emit('superchat', { id: 'sc:rel', roomId: '1001', text: 'b', amount: 30, occurredAt: at + 9, durationSec: 5 })
  env.advance(16)
  const first = store.getSnapshot().superChats
  assert.equal(first.length, 1)
  assert.equal(first[0].durationSec, 60)
  assert.equal(first[0].occurredAt, at)

  // All retained rooms still subscribed: array reference reused rather than recomputed.
  store.setParams('1001,1003', 'u')
  assert.equal(store.getSnapshot().superChats, first)
  store.setParams('1001', 'u')
  assert.equal(store.getSnapshot().superChats, first)

  // Replay after setParams: no new card; absolute time corrects the retained card; history gets one entry.
  env.sources.at(-1)!.emit('superchat', { id: 'sc:rel', roomId: '1001', text: 'c', amount: 30, occurredAt: at, expiresAt: at + 120_000 })
  env.advance(16)
  const snap = store.getSnapshot()
  assert.equal(snap.superChats.length, 1)
  assert.equal(snap.superChats[0].expiresAt, at + 120_000)
  assert.equal(snap.superChats[0].text, 'a')
  assert.equal(snap.feed.total, 1)
  assert.equal(snap.feed.byRoom['1001']?.messages.length, 1)
})

test('authoritative expired deadline retires a complete card immediately; later unknown or future low-confidence replays cannot revive it', t => {
  const env = installBrowserEnv(t)
  const store = env.createStore()
  store.setParams('1001')
  const [source] = env.sources
  const at = env.now()
  const base = { id: 'sc:exp', roomId: '1001', text: '首条', amount: 100, sender: '甲' }
  source.emit('danmaku', { id: 'dm-1', roomId: '1001', text: '普通', occurredAt: at })
  source.emit('superchat', { ...base, occurredAt: at, expiresAt: at + 600_000 })
  env.advance(16)
  const before = store.getSnapshot()
  assert.equal(before.superChats[0].expiresAt, at + 600_000)
  assert.deepEqual(before.feed.counts, { '1001': 1 })
  assert.equal(before.feed.total, 2)

  // Future lower-confidence (deadline-only) replay cannot bounce the complete countdown up.
  source.emit('superchat', { ...base, occurredAt: at + 1, expiresAt: at + 900_000, durationUnknown: true })
  env.advance(16)
  assert.equal(store.getSnapshot().superChats[0].expiresAt, at + 600_000)

  // Earlier, already-past authoritative deadline (older than the card's occurredAt) wins and retires it now.
  env.advance(10_000)
  const past = env.now() - 5_000
  source.emit('superchat', { ...base, occurredAt: env.now(), expiresAt: past, durationUnknown: true })
  env.advance(16)
  const after = store.getSnapshot()
  assert.equal(after.superChats.length, 1)
  assert.equal(after.superChats[0].expiresAt, past)
  assert.equal(after.superChats[0].durationUnknown, true)
  assert.equal(after.superChats[0].text, '首条')
  assert.equal(after.feed.total, 2)
  assert.deepEqual(after.feed.counts, { '1001': 1 })
  assert.equal(after.feed.messages.filter(m => m.id === 'sc:exp').length, 1)
  assert.equal(buildActiveSuperChatStack(after.superChats, new Set(), undefined, Date.now()).length, 0)

  // A later unknown-timing replay does not reset the card.
  source.emit('superchat', { ...base, occurredAt: env.now(), timingUnavailable: true })
  env.advance(16)
  assert.equal(store.getSnapshot().superChats[0].expiresAt, past)
  assert.equal(buildActiveSuperChatStack(store.getSnapshot().superChats, new Set(), undefined, Date.now()).length, 0)

  // A late deadline-only replay with a future expiresAt (no original start) must not revive it.
  source.emit('superchat', { ...base, occurredAt: env.now(), expiresAt: env.now() + 600_000, durationUnknown: true })
  env.advance(16)
  const stillRetired = store.getSnapshot()
  assert.equal(stillRetired.superChats.length, 1)
  assert.equal(stillRetired.superChats[0].expiresAt, past)
  assert.equal(stillRetired.superChats[0].text, '首条')
  assert.equal(stillRetired.feed.total, 2)
  assert.equal(stillRetired.feed.messages.filter(m => m.id === 'sc:exp').length, 1)
  assert.deepEqual(stillRetired.feed.counts, { '1001': 1 })
  assert.equal(buildActiveSuperChatStack(stillRetired.superChats, new Set(), undefined, Date.now()).length, 0)

  // A genuine complete future start/end authoritative correction can still restore it.
  const restored = env.now() + 300_000
  source.emit('superchat', { ...base, occurredAt: at, expiresAt: restored })
  env.advance(16)
  const back = store.getSnapshot()
  assert.equal(back.superChats[0].expiresAt, restored)
  assert.equal(back.superChats[0].durationUnknown, undefined)
  assert.equal(back.superChats[0].text, '首条')
  assert.equal(back.feed.total, 2)
  assert.deepEqual(back.feed.counts, { '1001': 1 })
  assert.equal(buildActiveSuperChatStack(back.superChats, new Set(), undefined, Date.now()).length, 1)
})

test('gift revisions keep one row and original position across SSE reconnects and isolate rooms and batch items', t => {
  const env = installBrowserEnv(t)
  const store = env.createStore()
  store.setParams('1001,1002')
  const source = env.sources[0]!
  const gift = { roomId: '1001', id: 'first', tid: 'same', giftName: '礼物', quantity: 1, occurredAt: env.now() }
  source.emit('gift', gift)
  source.emit('gift', { ...gift, tid: 'another', id: 'second', amountRmb: 1 })
  const rich = { ...gift, revision: 3, amountRmb: 15, giftFaceValueRmb: 500, fromBox: true, giftId: '5', batchComboId: 'burst' }
  source.emit('gift', rich)
  source.emit('gift', { ...gift, revision: 2, amountRmb: 20 })
  source.emit('gift', { ...gift, id: 'restart' })
  env.advance(16)
  const { items, total, byRoom } = store.getSnapshot().gifts
  assert.equal(total, 2)
  assert.deepEqual(items.map(g => g.id), ['second', 'first'])
  assert.deepEqual(items, byRoom['1001'].items)
  assert.equal(items[1].amountRmb, 15)
  assert.equal(items[1].giftFaceValueRmb, 500)
  assert.equal(items[1].batchComboId, 'burst')
  assert.equal(items[1].fromBox, true)
  source.emit('gift', { ...rich, id: 'restart', revision: 4, amountRmb: 0 })
  source.emit('gift', { ...rich, id: 'different-item', giftId: '6' })
  source.emit('gift', { ...rich, id: 'different-room', roomId: '1002' })
  source.emit('gift', { ...gift, id: 'ambiguous' })
  env.advance(16)
  const snap = store.getSnapshot().gifts
  assert.deepEqual(snap.counts, { '1001': 3, '1002': 1 })
  assert.equal(snap.total, 4)
  assert.equal(snap.items.at(-1)?.id, 'first')
  assert.equal(snap.items.at(-1)?.amountRmb, 0)
  assert.equal(snap.items.at(-1)?.isPaid, false)
  assert.equal(snap.items.at(-1)?.giftPaymentUnknown, undefined)
})

test('sparse reconnects cannot turn prize face value into spend or overwrite a reported zero', t => {
  const env = installBrowserEnv(t)
  const store = env.createStore()
  store.setParams('1001')
  const source = env.sources[0]!
  const base = { roomId: '1001', giftName: '奖品', quantity: 1, occurredAt: env.now() }
  const rich = { ...base, id: 'rich', amountRmb: 15, giftAmountSource: 'reported', fromBox: true, giftFaceValueRmb: 2233 }
  const sparse = { ...base, id: 'sparse', amountRmb: 2233, giftAmountSource: 'item' }
  for (const [tid, first, second] of [
    ['a', rich, sparse], ['b', sparse, rich],
    ['c', { ...rich, amountRmb: 0 }, sparse],
    ['d', sparse, { ...base, id: 'unpriced', fromBox: true, giftPaymentUnknown: true }],
  ] as const) {
    source.emit('gift', { ...first, tid, id: first.id + tid })
    source.emit('gift', { ...second, tid, id: second.id + tid })
  }
  env.advance(16)
  const { items } = store.getSnapshot().gifts
  assert.deepEqual(items.map(g => [g.tid, g.amountRmb]), [['d', undefined], ['c', 0], ['b', 15], ['a', 15]])
  assert.equal(items[0].giftPaymentUnknown, true)
  assert.equal(items[1].tier, 'S')
  assert.equal(items[2].giftFaceValueRmb, 2233)
})

test('reconnect enriches an anonymous box without disclosing the sender or accepting conflicting amounts', t => {
  const env = installBrowserEnv(t)
  const store = env.createStore()
  store.setParams('1001')
  const source = env.sources[0]!
  const base = { roomId: '1001', giftName: '奖品', quantity: 1, occurredAt: env.now(), tid: 'order' }
  const reveal = { ...base, senderUid: '123456', sender: '真实姓名', isHost: true }
  source.emit('gift', { ...base, id: 'box', amountRmb: 15, giftAmountSource: 'box', fromBox: true, sender: '匿名' })
  source.emit('gift', { ...reveal, id: 'item', amountRmb: 2233, giftAmountSource: 'item' })
  source.emit('gift', { ...reveal, id: 'collision', amountRmb: 1300, giftAmountSource: 'reported', senderUid: '654321' })
  source.emit('gift', { ...reveal, id: 'payment', amountRmb: 10, giftAmountSource: 'reported' })
  source.emit('gift', { ...reveal, id: 'stale', amountRmb: 25, giftAmountSource: 'reported' })
  env.advance(16)
  const { items, total } = store.getSnapshot().gifts
  assert.equal(total, 1)
  assert.equal(items[0].id, 'box')
  assert.equal(items[0].amountRmb, 10)
  assert.equal(items[0].giftFaceValueRmb, 2233)
  assert.equal(items[0].sender, '匿名')
  assert.equal(items[0].senderUid, undefined)
  assert.equal(items[0].isHost, undefined)
})

test('partial valuation facts converge across a reconnect without trusting unrecognized keys or mixing currencies', t => {
  const env = installBrowserEnv(t)
  const store = env.createStore()
  store.setParams('1001')
  const source = env.sources[0]!
  const base = { roomId: '1001', giftName: '奖品', quantity: 1, occurredAt: env.now(), roomSessionId: '1001:s1' }
  const item = { currency: 'gold', itemValue: 2233 }
  const box = { currency: 'gold', boxCost: 15 }
  for (const [tid, a, b] of [
    ['zero', { reported: 0 }, item],
    ['prize', { ...item, reported: 15 }, box],
    ['invalid', { reported: 'invalid' }, item],
    ['unknown', { itemValue: 2233 }, { boxCost: 15 }],
    ['conflict', { ...item, reported: 10 }, { currency: 'silver' }],
  ] as const) {
    source.emit('gift', { ...base, tid, id: tid + '1', amountRmb: 'reported' in a ? a.reported : undefined,
      giftValuation: { ...a, ignored: 'drop' } })
    source.emit('gift', { ...base, tid, id: tid + '2', roomSessionId: '1001:s2', giftValuation: b,
      fromBox: 'boxCost' in b, amountRmb: 'itemValue' in b ? b.itemValue : undefined })
  }
  env.advance(16)
  const { items, total } = store.getSnapshot().gifts
  assert.equal(total, 5)
  assert.ok(items.every(g => g.roomSessionId === '1001:s1' && g.giftValuation && !('ignored' in g.giftValuation)))
  const byId = new Map(items.map(g => [g.tid, g]))
  assert.equal(byId.get('zero')!.amountRmb, 0)
  assert.equal(byId.get('prize')!.amountRmb, 15)
  assert.equal(byId.get('prize')!.giftFaceValueRmb, 2233)
  assert.equal(byId.get('invalid')!.giftPaymentUnknown, true)
  assert.equal(byId.get('unknown')!.giftPaymentUnknown, true)
  assert.equal(byId.get('conflict')!.amountRmb, 10)
})

test('gift receipt identities in a quiet room survive a busy neighboring room', t => {
  const env = installBrowserEnv(t)
  const store = env.createStore()
  store.setParams('1001,1002')
  const source = env.sources[0]!
  const base = { roomId: '1001', id: 'quiet', tid: 'quiet-tid', giftName: '礼物', quantity: 1, occurredAt: env.now() }
  source.emit('gift', base)
  for (let i = 0; i < 550; i++) source.emit('gift', { ...base, id: 'noisy' + i, tid: 't' + i, roomId: '1002' })
  source.emit('gift', { ...base, revision: 1, amountRmb: 123 })
  env.advance(16)
  const quiet = store.getSnapshot().gifts.byRoom['1001']!
  assert.equal(quiet.total, 1)
  assert.equal(quiet.items[0]?.amountRmb, 123)
})

test('joined counts reflect the selected rooms, disconnect and account generation', t => {
  const env = installBrowserEnv(t)
  const store = env.createStore()
  const ids = ['1', '2', '3', '4']
  const summary = () => connectionSummary(ids, store.getSnapshot().states)
  store.setParams(ids.join(','), 'first')
  const source = env.sources[0]!
  for (const id of ['1', '2', '3', '5']) source.emit('room', { roomId: id, phase: 'joined' })
  source.emit('room', { roomId: '4', phase: 'retrying', limited: true })
  assert.equal(summary(), '3 / 4 路已连接 · 1 路受限')
  source.emit('pulse', {})
  source.emit('room', { roomId: '4', phase: 'joined' })
  assert.equal(summary(), '4 / 4 路已连接')
  assert.equal(connectionSummary([...ids, '5'], store.getSnapshot().states), '4 / 5 路已连接 · 1 路连接中')
  source.onerror!(new Event('error'))
  assert.deepEqual(store.getSnapshot().states, {})
  source.onopen!(new Event('open'))
  source.emit('room', { roomId: '4', phase: 'joined' })
  assert.equal(summary(), '1 / 4 路已连接 · 3 路连接中')
  store.setParams(ids.join(','), 'next')
  source.emit('room', { roomId: '4', phase: 'joined' })
  assert.deepEqual(store.getSnapshot().states, {})
})
