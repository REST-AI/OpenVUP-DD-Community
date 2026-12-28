import assert from 'node:assert/strict'
import test from 'node:test'
import { createDDEventEngine } from '../server/dd-event-engine.ts'
import { DDEventClientStore } from '../src/dd-event-client-store.ts'
import type { DDEvent } from '../src/dd-events.ts'
import {
  aggregateGiftCombos,
  foldEventsWithGiftCombos,
  giftComboKey,
  giftGroupEvent,
  matchesGiftThreshold,
  projectGiftRows,
  selectLiveGiftDockSlots,
  shouldShowMiniTileGiftBadge,
} from '../src/gift-display.ts'
import { clearGiftCatalogCache, lookupGiftCatalog, prefetchDesktopGiftCatalog } from '../src/gift-catalog-cache.ts'

function giftEv(patch: Partial<DDEvent> & { seq: number; id: string }): DDEvent {
  return {
    roomId: '1001',
    roomSessionId: '1001:s1',
    occurredAt: 1_700_000_000_000,
    kind: 'gift',
    tier: 'B',
    amountRmb: 10,
    isPaid: true,
    giftId: '31036',
    giftName: '小花花',
    quantity: 1,
    text: '送出 小花花 ×1',
    sender: '听众A',
    senderUid: '20001',
    ...patch,
  }
}

test('dd-event-engine attaches giftId, tid, and batchComboId onto committed gift events', () => {
  const engine = createDDEventEngine()
  const [ev] = engine.ingestCommand('1001', {
    cmd: 'SEND_GIFT',
    data: {
      uid: 30001,
      uname: '舰长甲',
      giftId: 32132,
      giftName: '浪漫城堡',
      num: 1,
      coin_type: 'gold',
      total_coin: 120_000,
      tid: 'tx-castle-1',
      batch_combo_id: 'batch-abc',
    },
  }, 1_700_000_000_000)
  assert.ok(ev)
  assert.equal(ev.giftId, '32132')
  assert.equal(ev.tid, 'tx-castle-1')
  assert.equal(ev.batchComboId, 'batch-abc')
})

test('DDEventClientStore updates paidTotalsByRoom by delta when a gift revision arrives via applyLiveEvents', () => {
  const store = new DDEventClientStore()
  const first = giftEv({ seq: 1, id: 'ev:1', amountRmb: 0, isPaid: false, tier: 'C', giftPaymentUnknown: true })
  store.applyLiveEvents([first], 1_700_000_001_000)
  assert.equal(store.getSnapshot().paidTotalsByRoom['1001'] ?? 0, 0)

  const revised: DDEvent = { ...first, revision: 2, amountRmb: 150, isPaid: true, tier: 'A', giftPaymentUnknown: undefined }
  store.applyLiveEvents([revised], 1_700_000_002_000)
  assert.equal(store.getSnapshot().paidTotalsByRoom['1001'], 150)

  const corrected: DDEvent = { ...revised, revision: 3, amountRmb: 120, isPaid: true, tier: 'A' }
  store.applyLiveEvents([corrected], 1_700_000_003_000)
  assert.equal(store.getSnapshot().paidTotalsByRoom['1001'], 120)
})

test('giftComboKey isolates anonymous senders, unknown payments, and blindboxes', () => {
  const anon1 = giftEv({ seq: 1, id: 'a1', senderUid: undefined, batchComboId: undefined })
  const anon2 = giftEv({ seq: 2, id: 'a2', senderUid: undefined, batchComboId: undefined })
  assert.notEqual(giftComboKey(anon1), giftComboKey(anon2))

  const known = giftEv({ seq: 3, id: 'k1', amountRmb: 10 })
  const unknown = giftEv({ seq: 4, id: 'u1', amountRmb: 0, isPaid: false, giftPaymentUnknown: true })
  assert.notEqual(giftComboKey(known), giftComboKey(unknown))

  const direct = giftEv({ seq: 5, id: 'd1' })
  const blind = giftEv({ seq: 6, id: 'b1', blindBoxName: '心动盲盒', giftFaceValueRmb: 50 })
  assert.notEqual(giftComboKey(direct), giftComboKey(blind))
})

test('aggregate-before-filter promotes 100x ¥0.1 from 1 user to ¥10 while blocking 100 users sending 1x ¥0.1', () => {
  const baseTime = 1_700_000_100_000
  const singleUserBursts: DDEvent[] = Array.from({ length: 10 }, (_, idx) =>
    giftEv({
      seq: idx + 1,
      id: `u1:${idx}`,
      occurredAt: baseTime + idx * 400,
      giftId: '31001',
      giftName: '粉丝团灯牌',
      quantity: 10,
      amountRmb: 1,
      senderUid: '50001',
      sender: '连击王',
    }),
  )

  const slotsSingle = selectLiveGiftDockSlots(singleUserBursts, {
    now: baseTime + 5_000,
    threshold: 'standard',
    maxSlots: 2,
    mountedAt: baseTime,
  })
  assert.equal(slotsSingle.length, 1)
  assert.equal(slotsSingle[0]!.totalQuantity, 100)
  assert.equal(slotsSingle[0]!.totalAmountRmb, 10)

  const hundredDistinctUsers: DDEvent[] = Array.from({ length: 100 }, (_, idx) =>
    giftEv({
      seq: idx + 1,
      id: `crowd:${idx}`,
      occurredAt: baseTime + idx * 20,
      giftId: '31001',
      giftName: '粉丝团灯牌',
      quantity: 1,
      amountRmb: 0.1,
      senderUid: String(60000 + idx),
      sender: `观众${idx}`,
    }),
  )

  const slotsCrowd = selectLiveGiftDockSlots(hundredDistinctUsers, {
    now: baseTime + 3_000,
    threshold: 'standard',
    maxSlots: 2,
    mountedAt: baseTime,
  })
  assert.equal(slotsCrowd.length, 0)
})

test('Scheme B dock enforces default >= ¥100 threshold, subfocus 1-slot cap, high-tier eviction protection, and backfill exclusion', () => {
  const baseTime = 1_700_000_200_000
  const events: DDEvent[] = [
    // Historical backfill (15s before mount) -> excluded from live dock
    giftEv({ seq: 1, id: 'old', occurredAt: baseTime - 15_000, amountRmb: 1245, tier: 'S', giftName: '小电视飞船' }),
    // Active Tier S flagship
    giftEv({ seq: 2, id: 'ship', occurredAt: baseTime + 100, amountRmb: 1245, tier: 'S', giftName: '小电视飞船', senderUid: '101' }),
    // Active Tier A
    giftEv({ seq: 3, id: 'diamond', occurredAt: baseTime + 200, amountRmb: 233, tier: 'A', giftName: '璀璨钻石', senderUid: '102' }),
    // Active Tier B (below >= ¥100 high threshold)
    giftEv({ seq: 4, id: 'tower', occurredAt: baseTime + 300, amountRmb: 45, tier: 'B', giftName: '摩天大楼', senderUid: '103' }),
    // Newer Tier B trying to evict Tier S/A when threshold is 'standard'
    giftEv({ seq: 5, id: 'energy', occurredAt: baseTime + 400, amountRmb: 10, tier: 'B', giftName: '能量加油', senderUid: '104' }),
  ]

  // Default 'high' (>= ¥100) shows only S + A on primary (2 slots), excludes backfill & B
  const primaryHigh = selectLiveGiftDockSlots(events, {
    now: baseTime + 1_000,
    threshold: 'high',
    maxSlots: 2,
    mountedAt: baseTime,
  })
  assert.deepEqual(primaryHigh.map(g => g.giftName), ['小电视飞船', '璀璨钻石'])

  // Subfocus caps at 1 slot and keeps highest tier (Tier S)
  const subfocus = selectLiveGiftDockSlots(events, {
    now: baseTime + 1_000,
    threshold: 'standard',
    maxSlots: 1,
    mountedAt: baseTime,
  })
  assert.deepEqual(subfocus.map(g => g.giftName), ['小电视飞船'])

  // Even under 'standard', newer Tier B items cannot evict active Tier S & A
  const protectedPrimary = selectLiveGiftDockSlots(events, {
    now: baseTime + 1_000,
    threshold: 'standard',
    maxSlots: 2,
    mountedAt: baseTime,
  })
  assert.deepEqual(protectedPrimary.map(g => g.giftName), ['小电视飞船', '璀璨钻石'])
})

test('blindbox effective value preserves paid amount on low prize and face value on jackpot', () => {
  const baseTime = 1_700_000_300_000
  const loseBox = giftEv({
    seq: 1, id: 'lose', occurredAt: baseTime, amountRmb: 15, giftFaceValueRmb: 5, blindBoxName: '心动盲盒',
  })
  const winBox = giftEv({
    seq: 2, id: 'win', occurredAt: baseTime + 100, amountRmb: 15, giftFaceValueRmb: 2233, blindBoxName: '心动盲盒', senderUid: '20002',
  })
  const groups = aggregateGiftCombos([loseBox, winBox])
  assert.equal(groups[0]!.effectiveValueRmb, 15)
  assert.equal(matchesGiftThreshold(groups[0]!, 'standard'), true)
  assert.equal(groups[1]!.effectiveValueRmb, 2233)
  assert.equal(groups[1]!.tier, 'S')
  assert.equal(matchesGiftThreshold(groups[1]!, 'high'), true)
})

test('mini tile gift badge threshold is >= ¥100 (Tier A/S) or watched/host', () => {
  assert.equal(shouldShowMiniTileGiftBadge({ kind: 'gift', tier: 'S' }), true)
  assert.equal(shouldShowMiniTileGiftBadge({ kind: 'gift', tier: 'A' }), true)
  assert.equal(shouldShowMiniTileGiftBadge({ kind: 'gift', tier: 'B' }), false)
  assert.equal(shouldShowMiniTileGiftBadge({ kind: 'gift', tier: 'C' }), false)
  assert.equal(shouldShowMiniTileGiftBadge({ kind: 'gift', tier: 'B', isWatchedUid: true }), true)
  assert.equal(shouldShowMiniTileGiftBadge({ kind: 'gift', tier: 'C', isHost: true }), true)
  assert.equal(shouldShowMiniTileGiftBadge({ kind: 'superchat', tier: 'B' }), true)
})

test('foldEventsWithGiftCombos folds 8s bursts with stable key and splits >8s silence or >60s span', () => {
  const t0 = 1_700_000_400_000
  const newestFirst: DDEvent[] = [
    giftEv({ seq: 4, id: 'g4', occurredAt: t0 + 20_000, quantity: 1, amountRmb: 10 }), // > 8s later -> separate
    { ...giftEv({ seq: 3, id: 'dm1', occurredAt: t0 + 3_000 }), kind: 'danmaku', text: '普通弹幕', amountRmb: 0, isPaid: false, tier: 'C' },
    giftEv({ seq: 2, id: 'g2', occurredAt: t0 + 2_000, quantity: 3, amountRmb: 30 }),
    giftEv({ seq: 1, id: 'g1', occurredAt: t0, quantity: 2, amountRmb: 20 }),
  ]

  const folded = foldEventsWithGiftCombos(newestFirst)
  assert.equal(folded.length, 3)
  assert.equal(folded[0]!.kind, 'event')
  assert.equal(folded[1]!.kind, 'event')
  assert.equal(folded[2]!.kind, 'gift-combo')
  if (folded[2]!.kind === 'gift-combo') {
    assert.equal(folded[2]!.key, 'combo:g1')
    assert.equal(folded[2]!.group.totalQuantity, 5)
    assert.equal(folded[2]!.group.totalAmountRmb, 50)
    assert.equal(folded[2]!.group.comboCount, 2)
  }
})

test('public shelf is single-flight, live main window only and never uses private quotes or ambiguous names', async t => {
  clearGiftCatalogCache()
  const calls: string[][] = []
  const item = {
    id: 'catalog:1', platformGiftId: '1', name: '小花花', category: 'catalog', unitPrice: 1, unitLabel: '电池',
    iconUrl: 'https://i0.hdslb.com/bfs/live/flower.png',
  }
  const location = { pathname: '/', search: '?view=danmaku', hash: '' }
  const commerce = {
    async getGiftContext(roomId: string, uid: string) {
      calls.push([roomId, uid])
      return {
        roomId: roomId === '2001' ? '999' : roomId, mode: 'bridge', accountUid: roomId === '2002' ? '12345' : '',
        items: [item, { ...item, platformGiftId: '2', category: 'bag' },
          { ...item, platformGiftId: '3', category: 'blindbox' }, { ...item, platformGiftId: '4', name: '同名' },
          { ...item, platformGiftId: '5', name: '同名', iconUrl: 'https://example.org/a.png' }],
      }
    },
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location, openvupDDDesktopAccount: { commerce } } })
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); clearGiftCatalogCache() })
  await prefetchDesktopGiftCatalog('1001', true)
  location.search = ''
  await prefetchDesktopGiftCatalog('1001', false)
  assert.equal(calls.length, 0)
  await Promise.all([prefetchDesktopGiftCatalog('1001', true), prefetchDesktopGiftCatalog('1001', true)])
  await prefetchDesktopGiftCatalog('1001', true)
  assert.deepEqual(calls, [['1001', '']])
  assert.equal(lookupGiftCatalog('1001', '1')?.iconUrl, item.iconUrl)
  assert.equal(lookupGiftCatalog('1001', undefined, '小花花')?.unitPrice, 1)
  assert.equal(lookupGiftCatalog('1001', undefined, '同名'), undefined)
  assert.equal(lookupGiftCatalog('1001', '5')?.iconUrl, undefined)
  for (const id of ['2', '3', '999']) assert.equal(lookupGiftCatalog('1001', id, '小花花'), undefined)
  for (const id of ['2001', '2002']) {
    await prefetchDesktopGiftCatalog(id, true)
    assert.equal(lookupGiftCatalog(id, '1'), undefined)
  }
  const pending = prefetchDesktopGiftCatalog('3000', true)
  clearGiftCatalogCache()
  await pending
  assert.equal(lookupGiftCatalog('3000', '1'), undefined)
})

test('combo position stays fixed across chat and transaction corrections, with exact split boundaries', () => {
  const gift = (seq: number, at: number) => giftEv({ id: 'g' + seq, seq, occurredAt: at, tid: 't' + seq })
  const first = gift(1, 0)
  const chat: DDEvent = { ...gift(2, 1), kind: 'danmaku' }
  const later = gift(3, 7999)
  const revision = { ...later, revision: 4, amountRmb: 70 }
  const before = foldEventsWithGiftCombos([chat, first])
  const after = foldEventsWithGiftCombos([revision, later, chat, first])
  assert.deepEqual(after.map(row => row.key), before.map(row => row.key))
  assert.equal(after[1]?.kind, 'gift-combo')
  if (after[1]?.kind === 'gift-combo') {
    assert.equal(after[1].group.totalQuantity, 2)
    assert.equal(after[1].group.totalAmountRmb, 80)
  }
  assert.equal(aggregateGiftCombos([first, gift(3, 8000)]).length, 2)
  const long = Array.from({ length: 11 }, (_, i) => gift(i + 1, i * 6000))
  assert.deepEqual(aggregateGiftCombos(long).map(g => g.comboCount), [10, 1])
  assert.equal(aggregateGiftCombos([first, { ...later, fromBox: true }]).length, 2)
  assert.equal(aggregateGiftCombos([first, { ...later, roomSessionId: 'new' }]).length, 2)
})

test('a second projection of the same order cannot unmask a sender or fill a reserved compact slot', () => {
  const first = giftEv({ seq: 1, id: 'masked', tid: 'same', sender: '匿名', senderUid: undefined })
  const extra = giftEv({ seq: 2, id: 'extra', tid: 'same', isHost: true, senderAvatar: 'avatar', amountRmb: 100 })
  const [group] = aggregateGiftCombos([extra, first], { currentAccountUid: extra.senderUid })
  assert.equal(group.totalQuantity, 1)
  assert.equal(group.totalAmountRmb, 100)
  assert.equal(group.sender, '匿名')
  assert.equal(group.senderUid, undefined)
  assert.equal(group.senderAvatar, undefined)
  assert.equal(group.isHost, undefined)
  assert.equal(group.isSelf, undefined)
  assert.deepEqual(selectLiveGiftDockSlots([extra, first], {
    now: first.occurredAt, threshold: 'all', maxSlots: 0,
  }), [])
})

test('a duplicate order with an earlier platform timestamp keeps the first identity, session and combo anchor', () => {
  const first = giftEv({
    id: 'masked', seq: 1, tid: 'one', sender: '匿名', senderUid: undefined,
    giftPaymentUnknown: true, amountRmb: 0, isPaid: false,
  })
  const extra = giftEv({
    id: 'public', seq: 3, tid: 'one', occurredAt: first.occurredAt - 1000, roomSessionId: '1001:s2',
    senderAvatar: 'avatar', medal: { name: 'test', level: 5 }, guardLevel: 2, isWatchedUid: true, isHost: true,
    amountRmb: 120, tier: 'A', iconUrl: 'https://i0.hdslb.com/gift.png',
  })
  const chat: DDEvent = { ...first, seq: 2, id: 'chat', kind: 'danmaku' }
  for (const events of [[extra, first], [first, extra]]) {
    const groups = aggregateGiftCombos(events, { currentAccountUid: extra.senderUid })
    assert.equal(groups.length, 1)
    const [group] = groups
    assert.equal(group.key, 'combo:masked')
    assert.equal(group.startedAt, first.occurredAt)
    assert.equal(group.isSelf, undefined)
    assert.equal(group.totalQuantity, 1)
    assert.equal(group.totalAmountRmb, 120)
    const event = giftGroupEvent(group)
    assert.equal(event.sender, '匿名')
    assert.equal(event.roomSessionId, first.roomSessionId)
    assert.equal(event.iconUrl, extra.iconUrl)
    for (const field of ['senderUid', 'senderAvatar', 'medal', 'guardLevel', 'isHost', 'isWatchedUid', 'giftPaymentUnknown'] as const) {
      assert.equal(event[field], undefined, field)
    }
  }
  assert.deepEqual(foldEventsWithGiftCombos([extra, chat, first]).map(row => row.key), ['chat', 'combo:masked'])
})

test('an anonymous gift stays anonymous across same-id revisions in replay, recent events and room pulses', () => {
  const first = giftEv({ id: 'masked', seq: 1, tid: 'one', sender: '匿名', senderUid: undefined })
  const correction = giftEv({
    id: first.id, seq: first.seq, tid: first.tid, revision: 2, occurredAt: first.occurredAt - 1000,
    senderAvatar: 'avatar', medal: { name: 'test', level: 3 }, guardLevel: 1, isHost: true, isWatchedUid: true,
    amountRmb: 120, tier: 'A',
  })
  const store = new DDEventClientStore()
  store.applyLiveEvents([first], first.occurredAt)
  const live = store.applyLiveEvents([correction], first.occurredAt)
  const replayStore = new DDEventClientStore()
  replayStore.applyLiveEvents([first], first.occurredAt)
  const replay = replayStore.applyReplay({ latestSeq: 2, events: [correction] }, first.occurredAt)
  const reversed = new DDEventClientStore().applyReplay({ latestSeq: 2, events: [correction, first] }, first.occurredAt)
  assert.deepEqual(reversed, [first, ...live])
  const demoted = store.applyLiveEvents([{ ...correction, revision: 3, tier: 'B', amountRmb: 0, isPaid: false }], first.occurredAt)
  assert.equal(demoted[0].tier, 'C')
  assert.equal(store.getSnapshot().unreadHighCount, 0)
  assert.equal(store.getSnapshot().paidTotalsByRoom[first.roomId], 0)
  assert.deepEqual(store.applyLiveEvents([correction], first.occurredAt), [])
  const snapshot = replayStore.getSnapshot()
  assert.equal(snapshot.paidTotalsByRoom[first.roomId], 120)
  assert.equal(snapshot.countsByRoom[first.roomId], 1)
  for (const projected of [
    aggregateGiftCombos([correction, first])[0].firstEvent, aggregateGiftCombos([first, correction])[0].firstEvent,
    snapshot.mergedEvents[0], snapshot.giftEventsByRoom[first.roomId][0], snapshot.recentHighValue[0],
    snapshot.pulsesByRoom[first.roomId].event, live[0], replay[0],
  ]) {
    assert.equal(projected.sender, '匿名')
    assert.equal(projected.occurredAt, first.occurredAt)
    assert.equal(projected.amountRmb, 120)
    assert.equal(projected.revision, 2)
    for (const field of ['senderUid', 'senderAvatar', 'medal', 'guardLevel', 'isHost', 'isWatchedUid'] as const) {
      assert.equal(projected[field], undefined, field)
    }
  }
})

test('a revised blind-box source splits the previous combo and retires its old anchor badge', () => {
  const store = new DDEventClientStore()
  const a = giftEv({ id: 'a', seq: 1, amountRmb: 60 })
  const b = giftEv({ id: 'b', seq: 2, amountRmb: 60 })
  store.applyLiveEvents([a, b], a.occurredAt)
  assert.equal(store.getSnapshot().unreadHighCount, 1)
  assert.equal(store.getSnapshot().pulsesByRoom['1001']?.event.amountRmb, 120)
  store.applyLiveEvents([{ ...b, fromBox: true, giftFaceValueRmb: 1, revision: 3 }], b.occurredAt)
  assert.equal(store.getSnapshot().unreadHighCount, 0)
  assert.equal(store.getSnapshot().pulsesByRoom['1001'], undefined)
  assert.equal(store.getSnapshot().paidTotalsByRoom['1001'], 120)
})

test('chat eviction cannot split a gift, change totals or replay an old badge', () => {
  const store = new DDEventClientStore()
  const first = giftEv({ seq: 1, id: 'first', amountRmb: 60 })
  const now = first.occurredAt
  store.applyLiveEvents([first], now)
  const ref = store.getSnapshot().giftEventsByRoom
  store.applyLiveEvents(Array.from({ length: 450 }, (_, i) => ({
    ...first, seq: i + 2, id: 'chat' + i, kind: 'danmaku' as const, amountRmb: 0, isPaid: false, tier: 'C' as const,
  })), now)
  assert.equal(store.getSnapshot().giftEventsByRoom, ref)
  assert.equal(store.getSnapshot().mergedEvents.some(e => e.id === first.id), false)
  const second = { ...first, seq: 452, id: 'second', occurredAt: now + 1000 }
  store.applyLiveEvents([second], now + 1000)
  const current = () => store.getSnapshot()
  assert.equal(current().pulsesByRoom['1001']?.event.amountRmb, 120)
  assert.equal(current().unreadHighCount, 1)
  assert.equal(current().paidTotalsByRoom['1001'], 120)
  const correction = { ...first, revision: 453, amountRmb: 30 }
  store.applyLiveEvents([correction, first], now + 2000)
  assert.equal(current().paidTotalsByRoom['1001'], 90)
  assert.equal(current().unreadHighCount, 0)
  assert.equal(current().pulsesByRoom['1001'], undefined)
  const late = { ...first, seq: 454, id: 'late', tier: 'S' as const, amountRmb: 500, occurredAt: now - 11000 }
  store.applyLiveEvents([late], now)
  assert.equal(current().paidTotalsByRoom['1001'], 590)
  assert.equal(current().unreadHighCount, 0)
  assert.equal(current().pulsesByRoom['1001'], undefined)
  assert.equal(selectLiveGiftDockSlots(current().giftEventsByRoom['1001']!, {
    now, mountedAt: now - 30000, threshold: 'high', maxSlots: 2,
  }).length, 0)
})

test('acknowledged combo stays quiet after metadata-only revision and a late order only affects history', () => {
  const store = new DDEventClientStore()
  const a = giftEv({ id: 'a', seq: 1, amountRmb: 60 })
  const b = giftEv({ id: 'b', seq: 2, amountRmb: 60 })
  store.applyLiveEvents([a, b], a.occurredAt)
  store.clearUnreadHighCount()
  store.acknowledgePulse('1001')
  store.applyLiveEvents([{ ...b, batchComboId: 'metadata', revision: 3 }], b.occurredAt)
  assert.equal(store.getSnapshot().unreadHighCount, 0)
  assert.equal(store.getSnapshot().pulsesByRoom['1001'], undefined)
  store.reset()
  const now = a.occurredAt
  store.applyLiveEvents([{ ...a, occurredAt: now - 5000, amountRmb: 1 }], now)
  store.applyLiveEvents([{ ...b, occurredAt: now - 11000, amountRmb: 100, tier: 'A' }], now)
  const gifts = store.getSnapshot().giftEventsByRoom['1001']!
  assert.equal(aggregateGiftCombos(gifts)[0]?.totalAmountRmb, 101)
  assert.equal(selectLiveGiftDockSlots(gifts, { now, threshold: 'high', maxSlots: 1 }).length, 0)
  assert.equal(store.getSnapshot().pulsesByRoom['1001'], undefined)
})


test('same-tier pulse order follows replay cursors across gifts and Super Chats', () => {
  const store = new DDEventClientStore()
  const first = giftEv({ id: 'earlier', seq: 1, amountRmb: 15, giftFaceValueRmb: 2233, tier: 'S', revision: 3 })
  const second = giftEv({ id: 'later', seq: 2, amountRmb: 900, tier: 'S', senderUid: '5555', occurredAt: first.occurredAt + 2000 })
  const sc: DDEvent = { ...second, id: 'sc', seq: 4, kind: 'superchat' }
  store.applyReplay({ latestSeq: 3, events: [second, first] }, second.occurredAt)
  assert.equal(store.getSnapshot().pulsesByRoom['1001']?.event.id, first.id)
  store.reset()
  store.applyReplay({ latestSeq: 4, events: [second, first, sc] }, second.occurredAt)
  assert.equal(store.getSnapshot().pulsesByRoom['1001']?.event.id, sc.id)
})

test('a newly promoted combo survives a free gift flood in the Studio and radar projection', () => {
  const a = giftEv({ id: 'first', seq: 1, amountRmb: 60 })
  const b = giftEv({ id: 'latest', seq: 302, amountRmb: 60 })
  const free = Array.from({ length: 300 }, (_, i) =>
    giftEv({ id: 'free' + i, seq: i + 2, senderUid: String(30000 + i), isPaid: false, amountRmb: 0, tier: 'C' }))
  const rows = projectGiftRows([b, ...free, a])
  const combo = rows.find(row => row.id === 'first')!
  assert.equal(combo.amountRmb, 120)
  assert.equal(combo.quantity, 2)
  assert.equal(combo.tier, 'A')
})
