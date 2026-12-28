import assert from 'node:assert/strict'
import test from 'node:test'
import type { DDEnergyBucket, DDEvent, DDRoomStats } from '../src/dd-events.ts'
import {
  buildStudioRoomStatsView,
  clampAmbientRgb,
  classifyStudioCardModel,
  countFocusCategories,
  eventAmountLabel,
  eventBadgeInfo,
  extractHotWords,
  formatEventsForClipboard,
  isFreeGift,
  matchesFocusCategory,
  matchesStudioSearch,
} from '../src/studio-inspector-model.ts'

function sampleEvent(patch: Partial<DDEvent>): DDEvent {
  return {
    seq: 1,
    id: 'ev:1',
    roomId: '9002',
    roomSessionId: '9002:s1',
    occurredAt: 1700000000000,
    kind: 'danmaku',
    tier: 'C',
    amountRmb: 0,
    isPaid: false,
    text: '普通弹幕',
    sender: '听众A',
    senderUid: '1001',
    ...patch,
  }
}

test('classifies Studio card models into L / M / S / XS cleanly', () => {
  assert.equal(classifyStudioCardModel(sampleEvent({ kind: 'superchat', isPaid: true, amountRmb: 500 })), 'L')
  assert.equal(classifyStudioCardModel(sampleEvent({ kind: 'guard', isPaid: true, amountRmb: 198 })), 'M')
  assert.equal(classifyStudioCardModel(sampleEvent({ kind: 'gift', isPaid: true, amountRmb: 52 })), 'M')
  assert.equal(classifyStudioCardModel(sampleEvent({ kind: 'danmaku' })), 'S')
  assert.equal(classifyStudioCardModel(sampleEvent({ kind: 'entry', text: '进入直播间' })), 'XS')
  assert.equal(classifyStudioCardModel(sampleEvent({ kind: 'room', text: '直播间已开始直播' })), 'XS')
})

test('counts and filters focus categories across amount thresholds', () => {
  const events: DDEvent[] = [
    sampleEvent({ id: '1', kind: 'superchat', tier: 'S', isPaid: true, amountRmb: 500, text: '高额SC' }),
    sampleEvent({ id: '2', kind: 'guard', tier: 'A', isPaid: true, amountRmb: 198, giftName: '舰长', text: '上舰' }),
    sampleEvent({ id: '3', kind: 'gift', tier: 'B', isPaid: true, amountRmb: 52, text: '礼物' }),
    sampleEvent({ id: '4', kind: 'danmaku', tier: 'B', isHost: true, text: '主播发言' }),
    sampleEvent({ id: '5', kind: 'superchat', tier: 'B', isPaid: true, amountRmb: 30, retracted: true, text: '已撤回SC' }),
    sampleEvent({ id: '6', kind: 'danmaku', tier: 'C', text: '普通水友' }),
  ]

  assert.equal(matchesFocusCategory(events[5]!, 'all'), false)
  assert.equal(matchesFocusCategory(events[4]!, 'retracted'), true)

  const countsAll = countFocusCategories(events, 0)
  assert.deepEqual(countsAll, {
    all: 5,
    sc: 2,
    guard: 1,
    paidGift: 1,
    vip: 1,
    retracted: 1,
  })

  const counts100 = countFocusCategories(events, 100)
  assert.deepEqual(counts100, {
    all: 2,
    sc: 1,
    guard: 1,
    paidGift: 0,
    vip: 0,
    retracted: 0,
  })
})

test('extracts hot words and merges server/local room stats cleanly', () => {
  const now = 1700000100000
  const events: DDEvent[] = [
    sampleEvent({ id: 'a', occurredAt: now - 5000, text: '好听', senderUid: '10', sender: '甲' }),
    sampleEvent({ id: 'b', occurredAt: now - 4000, text: '好听', senderUid: '11', sender: '乙' }),
    sampleEvent({ id: 'c', occurredAt: now - 3000, text: '好听', senderUid: '10', sender: '甲' }),
    sampleEvent({ id: 'd', occurredAt: now - 2000, text: '太稳了', senderUid: '10', sender: '甲' }),
    sampleEvent({ id: 'e', occurredAt: now - 1000, text: '太稳了', senderUid: '12', sender: '丙' }),
    sampleEvent({ id: 'f', occurredAt: now - 1500, kind: 'superchat', isPaid: true, amountRmb: 500, text: 'SC支持', senderUid: '10', sender: '甲' }),
  ]
  const buckets: DDEnergyBucket[] = [
    { roomId: '9002', bucketStartAt: now - 10_000, danmakuCount: 15, paidAmountRmb: 500, paidCount: 1, peakTier: 'S' },
  ]
  const serverStats: DDRoomStats = {
    roomId: '9002',
    observedSinceAt: now - 600_000,
    title: '不插电歌回',
    areaName: '虚拟主播 / 唱歌',
    titleChangeCount: 1,
    onlineCount: 4812,
    watchedCount: 124000,
    likeCount: 186000,
    fansCount: 942128,
    fansDelta: 128,
    totalEvents: 20,
    totalDanmaku: 18,
    activeSpeakers: 9,
    paidCount: 1,
    paidTotalRmb: 500,
    scRmb: 500,
    scCount: 1,
    guardRmb: 0,
    guardCount: 0,
    giftRmb: 0,
    giftCount: 0,
    topPaid: [{ uid: '10', name: '甲', value: 500 }],
    topChatters: [{ uid: '10', name: '甲', value: 3 }],
  }

  const hot = extractHotWords(events, now)
  assert.deepEqual(hot, [
    { phrase: '好听', count: 3 },
    { phrase: '太稳了', count: 2 },
  ])

  const view = buildStudioRoomStatsView({ roomId: '9002', liveEvents: events, buckets, serverStats, now })
  assert.equal(view.onlineCount, 4812)
  assert.equal(view.fansDelta, 128)
  assert.equal(view.danmakuPerMin, 15)
  assert.equal(view.hotWords.length, 2)
  assert.equal(view.topPaid[0]?.name, '甲')
})

test('blind prize filters use the larger value while room income and payer rankings use settlement', () => {
  const prize = sampleEvent({
    kind: 'gift', giftName: '星舰', blindBoxName: '新春福袋', text: '送出 星舰 ×1',
    amountRmb: 15, isPaid: true, giftFaceValueRmb: 2233, tier: 'S',
  })
  const small = { ...prize, id: 'small', giftFaceValueRmb: 3, amountRmb: 100, senderUid: '2002' }
  const unknown = { ...prize, id: 'unknown', amountRmb: 0, isPaid: false, giftPaymentUnknown: true as const }
  const normal = sampleEvent({ kind: 'gift', id: 'normal', isPaid: true, amountRmb: 30 })
  const silver = sampleEvent({ kind: 'gift', id: 'silver' })
  const events = [prize, small, unknown, normal, silver]

  assert.equal(matchesStudioSearch(prize, '新春福袋 >=500'), true)
  assert.equal(matchesStudioSearch(small, '>=30'), true)
  assert.equal(matchesStudioSearch({ ...small, giftFaceValueRmb: 0 }, '>=1'), true)
  assert.equal(matchesStudioSearch(unknown, '>=500'), true)
  assert.equal(matchesStudioSearch(normal, '>=30'), true)
  assert.equal(countFocusCategories(events, 500).all, 2)
  assert.equal(countFocusCategories(events, 500).paidGift, 2)
  assert.equal(classifyStudioCardModel(unknown), 'M')
  assert.equal(isFreeGift(unknown), false)
  assert.equal(isFreeGift(silver), true)
  assert.equal(matchesFocusCategory(unknown, 'paidGift'), true)
  assert.equal(matchesFocusCategory({ ...unknown, giftPaymentUnknown: undefined }, 'paidGift'), true)
  assert.equal(isFreeGift({ ...silver, fromBox: true }), false)
  assert.equal(isFreeGift({ ...silver, isWatchedUid: true }), false)
  assert.equal(eventAmountLabel(normal), '¥30')
  assert.equal(eventAmountLabel(silver), undefined)
  assert.equal(eventAmountLabel(prize), '面值 ¥2,233 · 计入 ¥15')
  assert.match(eventBadgeInfo(unknown)?.text ?? '', /面值 ¥2,233 · 计入\s*未知/)
  assert.match(formatEventsForClipboard([prize, small]), /面值 ¥3 · 计入 ¥100/)

  const stats = buildStudioRoomStatsView({ roomId: prize.roomId, liveEvents: events, buckets: [] })
  assert.equal(stats.paidCount, 3)
  assert.equal(stats.paidTotalRmb, 145)
  assert.equal(stats.giftRmb, 145)
  assert.deepEqual(stats.topPaid.map(p => [p.uid, p.value]), [['2002', 100], ['1001', 45]])
})

test('formats filtered clipboard export and clamps neon RGB for Strategy A ambient glass', () => {
  const exported = formatEventsForClipboard([
    sampleEvent({ kind: 'superchat', isPaid: true, amountRmb: 500, sender: '星野琉璃', senderUid: '28491042', text: '清唱太稳了' }),
  ])
  assert.match(exported, /\[SC ¥500\] 星野琉璃 \(UID 28491042\): 清唱太稳了/)

  // Pure neon magenta (255, 0, 255) must be strongly desaturated into a calm optical tint
  const clamped = clampAmbientRgb(255, 0, 255).split(',').map(v => Number(v.trim()))
  assert.equal(clamped.length, 3)
  const spread = Math.max(...clamped) - Math.min(...clamped)
  assert.ok(spread < 90, `expected desaturated RGB spread < 90, got ${clamped.join(',')}`)
})
