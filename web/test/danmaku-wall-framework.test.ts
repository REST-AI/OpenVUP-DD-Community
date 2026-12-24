import assert from 'node:assert/strict'
import test from 'node:test'
import {
  giftsEmptyText,
  interleaveTimelineEntries,
  isTimelineGift,
  ordinaryMessageCount,
  stabilizeMergedRows,
  superChatEmptyText,
  timelineClock,
  timelineEmptyText,
  timelineEntryKey,
  WALL_RENDERER,
  type WallRenderer,
} from '../src/danmaku-wall/types.ts'

test('danmaku wall uses the pure-Solid renderer marker', () => {
  const renderer: WallRenderer = WALL_RENDERER
  assert.equal(renderer, 'solid')
  assert.match(timelineClock.format(1760000000000), /^\d{2}:\d{2}:\d{2}$/)
})

test('timelineEmptyText matches active and filtered states', () => {
  assert.equal(timelineEmptyText(false), '接入直播间后，弹幕会汇入这里。')
  assert.equal(timelineEmptyText(false, '1001'), '这个房间没有已接收的弹幕。')
  assert.equal(timelineEmptyText(true), '等待房间里的新弹幕。')
  assert.equal(timelineEmptyText(true, '1001'), '这个房间暂未收到弹幕。')
  assert.equal(giftsEmptyText(false), '接入直播间后，礼物会显示在这里。')
  assert.equal(giftsEmptyText(false, '1001'), '这个房间没有已接收的礼物。')
  assert.equal(giftsEmptyText(true), '等待房间里的礼物动态。')
  assert.equal(giftsEmptyText(true, '1001'), '这个房间暂未收到礼物。')
  assert.equal(superChatEmptyText(false), '接入直播间后，醒目留言会展示在这里。')
  assert.equal(superChatEmptyText(true, '1001'), '这个房间暂未收到醒目留言。')
  assert.equal(superChatEmptyText(true, undefined, 2), '当前没有展示中的醒目留言，可在历史中回看。')
})

test('interleaveTimelineEntries keeps all unchanged entry references stable across 300-row updates and updates changed content for the same ID', () => {
  const initialMessages = Array.from({ length: 300 }, (_, i) => ({
    id: `m-${300 - i}`,
    roomId: 300 - i === 251 ? '1002' : '1001',
    text: `第 ${300 - i} 条弹幕`,
    sender: `观众${300 - i}`,
    occurredAt: 10_000 + (300 - i) * 10,
  }))
  const initialGifts = [
    { id: 'm-250', roomId: '1001', giftName: '小花花', quantity: 1, sender: '礼物甲', occurredAt: 10_000 + 250 * 10 + 5 },
    { id: 'g-1', roomId: '1002', giftName: '灯牌', quantity: 2, occurredAt: 10_000 + 100 * 10 + 5 },
  ]

  const firstStabilized = stabilizeMergedRows(
    initialMessages.map(message => ({ message, count: 1, senders: message.sender ? [message.sender] : [] })),
    new Map(),
  )
  const firstPure = interleaveTimelineEntries(firstStabilized.rows, [])
  assert.equal(firstPure, firstStabilized.rows)
  assert.equal(interleaveTimelineEntries([], initialGifts), initialGifts)
  const firstMixed = interleaveTimelineEntries(firstStabilized.rows, initialGifts)
  assert.equal(firstMixed.length, 302)
  const initialGiftIndex = firstMixed.indexOf(initialGifts[0])
  assert.equal(firstMixed[initialGiftIndex - 1], firstStabilized.byId.get('m-251'))
  assert.equal(firstMixed[initialGiftIndex], initialGifts[0])
  assert.equal(firstMixed[initialGiftIndex + 1], firstStabilized.byId.get('m-250'))

  // Append a new 301st message (evicting oldest m-1) and update content on existing danmaku ID m-200 and gift ID g-1.
  const newestMessage = { id: 'm-301', roomId: '1001', text: '最新一条', sender: '观众301', occurredAt: 10_000 + 301 * 10 }
  const updatedMessage200 = { ...initialMessages[100], text: '更新后的第 200 条弹幕' }
  const nextMessages = [newestMessage, ...initialMessages.slice(0, 299)]
  nextMessages[101] = updatedMessage200
  const updatedGift1 = { ...initialGifts[1], quantity: 5 }
  const nextGifts = [initialGifts[0], updatedGift1]

  const secondStabilized = stabilizeMergedRows(
    nextMessages.map(message => ({
      message,
      count: message.id === 'm-299' ? 2 : 1,
      senders: message.id === 'm-299' ? [message.sender!, '追加观众'] : [message.sender!],
    })),
    firstStabilized.byId,
  )
  const secondPure = interleaveTimelineEntries(secondStabilized.rows, [])
  assert.equal(secondPure, secondStabilized.rows)
  const secondMixed = interleaveTimelineEntries(secondStabilized.rows, nextGifts)
  assert.equal(secondMixed.length, 302)

  const firstByKey = new Map(firstMixed.map(entry => [timelineEntryKey(entry), entry]))
  const secondByKey = new Map(secondMixed.map(entry => [timelineEntryKey(entry), entry]))

  // Every unchanged danmaku and gift across the 300-row window keeps the exact same object reference.
  let unchangedCount = 0
  for (const [key, entry] of secondByKey) {
    if (key === 'dm:m-301' || key === 'dm:m-299' || key === 'dm:m-200' || key === 'gift:g-1') continue
    assert.equal(entry, firstByKey.get(key), `expected unchanged entry ${key} to retain identity`)
    unchangedCount++
  }
  assert.equal(unchangedCount, 298) // 297 unchanged danmaku + 1 unchanged gift (gift:m-250)
  assert.equal(secondStabilized.byId.get('m-251'), firstStabilized.byId.get('m-251'))

  // Colliding business ID m-250 stays distinct between danmaku and gift namespaces and preserves order.
  assert.equal(secondByKey.get('gift:m-250'), initialGifts[0])
  assert.equal(secondByKey.get('dm:m-250'), firstByKey.get('dm:m-250'))
  assert.notEqual(secondByKey.get('gift:m-250'), secondByKey.get('dm:m-250'))
  assert.ok(secondMixed.indexOf(secondByKey.get('gift:m-250')!) < secondMixed.indexOf(secondByKey.get('dm:m-250')!))

  // Updated content under the same business ID produces a new reference with updated fields.
  const dm200 = secondByKey.get('dm:m-200')!
  assert.notEqual(dm200, firstByKey.get('dm:m-200'))
  assert.equal(!isTimelineGift(dm200) && dm200.message.text, '更新后的第 200 条弹幕')

  const dm299 = secondByKey.get('dm:m-299')!
  assert.notEqual(dm299, firstByKey.get('dm:m-299'))
  assert.equal(!isTimelineGift(dm299) && dm299.count, 2)
  assert.deepEqual(!isTimelineGift(dm299) ? dm299.senders : [], ['观众299', '追加观众'])

  const gift1 = secondByKey.get('gift:g-1')!
  assert.notEqual(gift1, firstByKey.get('gift:g-1'))
  assert.equal(isTimelineGift(gift1) && gift1.quantity, 5)
})

test('ordinaryMessageCount sums per-room ordinary counts without Super Chats', () => {
  assert.equal(ordinaryMessageCount({}), 0)
  assert.equal(ordinaryMessageCount({ '1001': 2, '1002': 1 }), 3)
  assert.equal(ordinaryMessageCount({ '1001': 2, '1002': 1, '1003': 0 }), 3)
})
