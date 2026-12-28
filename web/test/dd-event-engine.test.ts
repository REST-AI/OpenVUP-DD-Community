import assert from 'node:assert/strict'
import test from 'node:test'
import { createDDEventEngine } from '../server/dd-event-engine.ts'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { backendHttp } from './backend-http.ts'

test('ranks blind-box prizes by face value and counts only the reported spend', () => {
  const engine = createDDEventEngine()
  const room = '1001'
  const now = Date.now()
  const data = {
    uid: 30001, giftName: '浪漫城堡', num: 1, coin_type: 'gold',
    price: 2_233_000, total_coin: 15_000, tid: 'blind-order',
    blind_gift: { original_gift_name: '心动盲盒', original_gift_price: 15_000 },
  }
  const [gift] = engine.ingestCommand(room, { cmd: 'SEND_GIFT', data }, now)
  assert.equal(gift.amountRmb, 15)
  assert.equal(gift.giftFaceValueRmb, 2233)
  assert.equal(gift.blindBoxName, '心动盲盒')
  assert.equal(gift.tier, 'S')
  assert.deepEqual(engine.ingestCommand(room, { cmd: 'SEND_GIFT', data }, now), [])
  assert.deepEqual(engine.ingestCommand(room, { cmd: 'COMBO_SEND', data }, now), [])

  const watching = new Set(['30001'])
  assert.equal(engine.search({ q: '浪漫城堡 >=500', highlightUids: watching }).items[0]?.tier, 'S')
  assert.equal(engine.search({ q: '心动盲盒', minAmount: 500 }).totalMatched, 1)
  assert.equal(engine.getReplaySince(0, [room], watching).events[0].giftFaceValueRmb, 2233)
  const snapshot = engine.getInitialSnapshot([room], watching)
  assert.equal(snapshot.recentHighValue[0].tier, 'S')
  assert.equal(snapshot.energy[room][0].peakTier, 'S')
  assert.equal(snapshot.energy[room][0].paidAmountRmb, 15)
  assert.equal(snapshot.paidTotalsByRoom[room], 15)
  assert.equal(snapshot.roomStats[room].giftRmb, 15)
  assert.equal(snapshot.roomStats[room].topPaid[0].value, 15)
  assert.equal(engine.getUidFootprint('30001')?.totalAmountRmb, 15)
})

test('unreported blind-box spend can surface a prize without adding to contributions', () => {
  const engine = createDDEventEngine()
  const [gift] = engine.ingestCommand('1001', { cmd: 'SEND_GIFT', data: {
    giftName: '样本奖品', uid: 30001, coin_type: 'gold', num: 2, price: 300_000,
    blind_gift: { original_gift_name: '样本盲盒' },
  } })
  assert.equal(gift.giftFaceValueRmb, 600)
  assert.equal(gift.giftPaymentUnknown, true)
  assert.equal(gift.isPaid, false)
  assert.equal(gift.tier, 'S')
  assert.equal(engine.search({ minAmount: 500 }).totalMatched, 1)
  assert.equal(engine.getRoomStats('1001').paidCount, 0)
  assert.equal(engine.getUidFootprint('30001')?.totalAmountRmb, 0)
})

test('a lean JSON receipt and a rich V2 receipt converge in either order and replay as one gift', () => {
  const pb = 'ShcIBxD7+wEaDOW/g+WKqOebsuebkjCYdVIuCIT7ARIM5rWq5ryr5Z+O5aChGAIoqKWIATiowwFCBGdvbGRKBHR4LWFw/6ziBFIUEgbml6DmlYgYACioRkoFd3JvbmdSAYBSGAgHEgPoirEYASjQD0IEZ29sZEoEdHgtYg=='
  const v2 = { cmd: 'SEND_GIFT_V2', data: { pb } } // Includes a second 15-yuan transaction, 花.
  const v1 = { cmd: 'SEND_GIFT', data: {
    giftName: '浪漫城堡', num: 2, coin_type: 'gold', total_coin: 25_000, tid: 'tx-a',
  } }
  for (const richFirst of [false, true]) {
    const engine = createDDEventEngine()
    const [first] = engine.ingestCommand('123', richFirst ? v2 : v1)
    const cursor = engine.getInitialSnapshot(['123'], new Set()).latestSeq
    const delivered = engine.ingestCommand('123', richFirst ? v1 : v2)
    const [castle] = engine.search({ q: '浪漫城堡 >=500' }).items
    assert.equal(castle.id, first.id)
    assert.equal(castle.seq, first.seq)
    assert.equal(castle.giftFaceValueRmb, 4466)
    assert.equal(castle.amountRmb, 25)
    assert.equal(castle.tier, 'S')
    assert.equal(engine.getRoomStats('123').totalEvents, 2)
    assert.equal(engine.getRoomStats('123').paidTotalRmb, 40)
    assert.deepEqual(engine.ingestCommand('123', v1), [])
    assert.deepEqual(engine.ingestCommand('123', v2), [])
    const replay = engine.getReplaySince(cursor, ['123'], new Set())
    if (richFirst) {
      assert.deepEqual(delivered, [])
      assert.deepEqual(replay.events, [])
    } else {
      assert.ok(castle.revision! > cursor)
      assert.equal(replay.events.filter(e => e.id === castle.id).length, 1)
      assert.equal(delivered.find(e => e.id === castle.id)?.revision, castle.revision)
      assert.equal(replay.events.find(e => e.id === castle.id)?.revision, castle.revision)
      assert.deepEqual(engine.getReplaySince(replay.latestSeq, ['123'], new Set()).events, [])
    }
  }
})

test('a revised price updates existing totals, rankings, energy and marker without duplicating the purchase', () => {
  const engine = createDDEventEngine()
  const now = 1_700_000_000_000
  const base = { giftName: '样本', num: 1, uid: 30001, tid: 'revised', coin_type: 'gold' }
  const post = (data: Record<string, unknown>) => engine.ingestCommand('123', { cmd: 'SEND_GIFT', data: { ...base, ...data } }, now)
  const [ev] = post({ price: 750_000 })
  const marker = engine.addMarker({ roomId: '123', triggerSeq: ev.seq })
  assert.equal(ev.tier, 'S')
  post({ uid: 30002, tid: 'independent', total_coin: 120_000 })
  const [small] = post({ price: 2000, blind_gift: { original_gift_name: '样本盒', original_gift_price: 15_000 } })
  assert.equal(small.tier, 'B')
  assert.equal(small.amountRmb, 15)
  assert.equal(small.giftFaceValueRmb, 2)
  assert.equal(engine.search({ minAmount: 500 }).totalMatched, 0)
  assert.equal(engine.getUidFootprint('30001')?.totalAmountRmb, 15)
  assert.equal(engine.getRoomSnapshot(['123']).paidTotalsByRoom['123'], 135)
  const bucket = engine.getRoomEnergy('123')[0]
  assert.deepEqual([bucket.paidCount, bucket.paidAmountRmb, bucket.peakTier], [2, 135, 'A'])
  assert.equal(engine.listMarkers().find(m => m.id === marker?.id)?.triggerEvent?.giftFaceValueRmb, 2)
  const [zero] = post({ total_coin: 0 })
  assert.equal(zero.amountRmb, 0)
  assert.equal(zero.giftPaymentUnknown, undefined)
  assert.equal(engine.getRoomStats('123').totalEvents, 2)
  assert.equal(engine.getRoomStats('123').giftCount, 1)
  assert.equal(engine.getRoomStats('123').giftRmb, 120)
  assert.deepEqual(engine.getRoomStats('123').topPaid.map(p => p.uid), ['30002'])
  assert.equal(engine.getUidFootprint('30001')?.totalAmountRmb, 0)
  assert.equal(engine.getUidFootprint('30001')?.rooms[0]?.paidAmountRmb, 0)
  assert.deepEqual(post({ total_coin: 0 }), [])
})

test('replay delivers an earlier gift upgraded to S after the intervening S alert', () => {
  const engine = createDDEventEngine()
  const base = { giftName: '奖品', num: 1, coin_type: 'gold' }
  const post = (data: Record<string, unknown>) => engine.ingestCommand('123', { cmd: 'SEND_GIFT', data: { ...base, ...data } })[0]
  const early = post({ tid: 'early', total_coin: 15000 })
  const later = post({ tid: 'later', total_coin: 900000 })
  const rich = post({ tid: 'early', price: 2233000, blind_gift: { original_gift_name: '盒' } })
  assert.ok(rich.revision! > later.seq)
  for (const cursor of [0, early.seq]) {
    const replay = engine.getReplaySince(cursor, ['123'], new Set())
    assert.deepEqual(replay.events.map(({ seq, tier }) => [seq, tier]), [[later.seq, 'S'], [early.seq, 'S']])
  }
})

test('a malformed transaction total stays unknown across sparse projections until valid evidence arrives', () => {
  for (const totals of [[undefined, 'bad'], ['bad', undefined]]) {
    const engine = createDDEventEngine()
    const post = (total_coin: unknown) => engine.ingestCommand('123', { cmd: 'SEND_GIFT', data: {
      giftName: '礼物', tid: 'same', coin_type: 'gold', num: 1, price: 100000, total_coin,
    } })
    totals.forEach(post)
    assert.equal(engine.search().items[0].giftPaymentUnknown, true)
    assert.equal(engine.getRoomStats('123').giftRmb, 0)
    post(2000)
    assert.equal(engine.search().items[0].giftPaymentUnknown, undefined)
    assert.equal(engine.getRoomStats('123').giftRmb, 2)
  }
})

test('a quiet room replays its retained gift after other rooms fill the global revision history', () => {
  const engine = createDDEventEngine()
  function post(room: string, tid: string, total_coin?: number) {
    engine.ingestCommand(room, { cmd: 'SEND_GIFT', data: {
      giftName: '礼物', num: 1, coin_type: 'gold', price: 15000, tid, total_coin,
    } })
  }
  post('101', 'quiet')
  const cursor = engine.getInitialSnapshot(['101'], new Set()).latestSeq
  post('101', 'quiet', 12000)
  for (let i = 0; i < 5000; i++) {
    post('102', String(i))
    post('102', String(i), 10000)
  }
  assert.deepEqual(engine.getReplaySince(cursor, ['101'], new Set()).events.map(e => e.amountRmb), [12])
})

test('distinct items sharing a transaction id remain independent and late revisions do not corrupt a reopened room', () => {
  const engine = createDDEventEngine()
  function post(room: string, giftId: number, price: number, data = {}) {
    return engine.ingestCommand(room, { cmd: 'SEND_GIFT', data: {
      giftName: '同名礼物', num: 1, uid: 30001, tid: 'batch-id', coin_type: 'gold', giftId, price, ...data,
    } })
  }
  post('123', 1, 15000)
  post('123', 2, 16000)
  assert.equal(engine.getRoomStats('123').totalEvents, 2)
  for (let i = 0; i < 32; i++) post(String(200 + i), 1, 1000)
  post('123', 3, 3000)
  post('123', 1, 15000, { total_coin: 0 })
  assert.equal(engine.getRoomStats('123').paidCount, 1)
  assert.equal(engine.getRoomStats('123').paidTotalRmb, 3)
  assert.equal(engine.getRoomSnapshot(['123']).paidTotalsByRoom['123'], 3)
})

test('normalizes paid gifts, superchats, retractions, and deduplicated guards into RMB tiers', () => {
  const engine = createDDEventEngine()
  engine.setRoomOwner('1001', '990001')

  // Host danmaku -> Tier B
  const hostEv = engine.ingestCommand('1001', {
    cmd: 'DANMU_MSG',
    info: [[0, 1, 25, 16777215, 1700000000000], '晚上好大家！', [990001, '主播本人']],
  }, 1700000000000)
  assert.equal(hostEv.length, 1)
  assert.equal(hostEv[0].tier, 'B')
  assert.equal(hostEv[0].isHost, true)

  // Gold SEND_GIFT (120,000 gold seeds = ¥120 -> Tier A) vs silver gift (¥0 -> Tier C)
  const goldGift = engine.ingestCommand('1001', {
    cmd: 'SEND_GIFT',
    data: {
      uid: 30001,
      uname: '金主甲',
      giftName: '告白气球',
      giftId: 31036,
      num: 1,
      coin_type: 'gold',
      total_coin: 120_000,
      timestamp: 1700000001,
    },
  }, 1700000001000)
  assert.equal(goldGift.length, 1)
  assert.equal(goldGift[0].amountRmb, 120)
  assert.equal(goldGift[0].isPaid, true)
  assert.equal(goldGift[0].tier, 'A')

  const silverGift = engine.ingestCommand('1001', {
    cmd: 'SEND_GIFT',
    data: {
      uid: 30002,
      uname: '路人乙',
      giftName: '辣条',
      num: 10,
      coin_type: 'silver',
      total_coin: 1000,
    },
  }, 1700000001500)
  assert.equal(silverGift.length, 1)
  assert.equal(silverGift[0].amountRmb, 0)
  assert.equal(silverGift[0].isPaid, false)
  assert.equal(silverGift[0].tier, 'C')

  // The two ¥120 transactions and repeated cumulative snapshots represent ¥240.
  for (const quantity of [1, 2]) {
    if (quantity === 2) engine.ingestCommand('1001', {
      cmd: 'SEND_GIFT',
      data: { uid: 30001, giftName: '告白气球', num: 1, coin_type: 'gold', total_coin: 120_000 },
    }, 1700000002000)
    const combo = engine.ingestCommand('1001', {
      cmd: 'COMBO_SEND',
      data: { uid: 30001, gift_name: '告白气球', combo_num: quantity, coin_type: 'gold', combo_total_coin: 120_000 * quantity },
    }, 1700000002000 + quantity)
    assert.deepEqual(combo, [])
  }
  assert.equal(engine.getUidFootprint('30001')?.totalAmountRmb, 240)

  // SuperChat ¥500 + retraction via SUPER_CHAT_MESSAGE_DELETE
  const sc = engine.ingestCommand('1001', {
    cmd: 'SUPER_CHAT_MESSAGE',
    data: {
      id: 8801,
      uid: 30001,
      price: 500,
      message: '五百元醒目留言测试',
      start_time: 1700000003,
      end_time: 1700000303,
      user_info: { uname: '金主甲' },
    },
  }, 1700000003000)
  assert.equal(sc.length, 1)
  assert.equal(sc[0].tier, 'S')
  assert.equal(sc[0].amountRmb, 500)

  engine.ingestCommand('1001', {
    cmd: 'SUPER_CHAT_MESSAGE_DELETE',
    data: { ids: [8801] },
  }, 1700000004000)
  const foundSc = engine.search({ q: '五百元醒目留言测试' }).items[0]
  assert.equal(foundSc?.retracted, true)

  // A ¥198 list price and a matching ¥98 receipt count only the settled payment.
  const guard1 = engine.ingestCommand('1001', {
    cmd: 'GUARD_BUY',
    data: { uid: 40001, username: '新舰长', guard_level: 3, gift_name: '舰长', num: 1, price: 198_000 },
  }, 1700000005000)
  assert.deepEqual(guard1, [])

  const guardToast = engine.ingestCommand('1001', {
    cmd: 'USER_TOAST_MSG_V2',
    data: {
      sender_uinfo: { uid: 40001, base: { name: '新舰长' } }, guard_info: { guard_level: 3 },
      pay_info: { num: 1, price: 98_000 }, toast_msg: '<%新舰长%> 开通了舰长',
    },
  }, 1700000006500)
  assert.equal(guardToast.length, 1)
  assert.equal(guardToast[0].amountRmb, 98)

  const guardFootprint = engine.getUidFootprint('40001')
  assert.ok(guardFootprint)
  assert.equal(guardFootprint.totalAmountRmb, 98)
  assert.equal(engine.getInitialSnapshot(['1001'], new Set()).paidTotalsByRoom['1001'], 838)
})

test('decodes paid gift V2 totals and excludes non-entry interactions', () => {
  const engine = createDDEventEngine()
  // One gift item: quantity 2, unit 60,000, total 120,000, gold, transaction ID order-001.
  const pb = 'CLHqARIGdmlld2VyUi8IvPIBEgzlkYrnmb3msJTnkIMYAiABKODUAzjAqQdCBGdvbGRKCW9yZGVyLTAwMQ=='
  const [gift] = engine.ingestCommand('1001', { cmd: 'SEND_GIFT_V2', data: { pb } })
  assert.equal(gift.amountRmb, 120)
  assert.equal(gift.tier, 'A')
  const legacyGift = { cmd: 'SEND_GIFT', data: { uid: 30001, giftId: 31036, giftName: '告白气球', num: 2, coin_type: 'gold', total_coin: 120_000, tid: 'order-001' } }
  assert.deepEqual(engine.ingestCommand('1001', legacyGift), [])
  assert.deepEqual(engine.ingestCommand('1001', { cmd: 'SEND_GIFT_V2', data: { pb } }), [])
  assert.equal(engine.getUidFootprint('30001')?.totalAmountRmb, 120)
  assert.deepEqual(engine.ingestCommand('1001', { cmd: 'INTERACT_WORD', data: { uid: 30001, msg_type: 2 } }), [])
})

test('counts distinct guard orders even when identical purchases arrive together', () => {
  const engine = createDDEventEngine()
  for (const order of ['order-a', 'order-a', 'order-b']) {
    engine.ingestCommand('1001', { cmd: 'USER_TOAST_MSG_V2', data: {
      sender_uinfo: { uid: 30001, base: { name: '观众' } }, guard_info: { guard_level: 3 },
      pay_info: { num: 1, price: 198_000, payflow_id: order },
    } }, 1700000000000)
  }
  assert.deepEqual(engine.ingestCommand('1001', { cmd: 'GUARD_BUY', data: {
    uid: 30001, username: '观众', guard_level: 3, num: 1, payflow_id: 'order-b', price: 198_000,
  } }, 1700000000001), [])
  assert.equal(engine.getUidFootprint('30001')?.totalAmountRmb, 396)
})

test('keeps an unconfirmed guard purchase visible without counting its list price', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const engine = createDDEventEngine()
  engine.ingestCommand('1001', { cmd: 'GUARD_BUY', data: {
    uid: 30001, username: '观众', guard_level: 3, num: 1, price: 198_000,
  } })
  t.mock.timers.tick(8000)
  const [guard] = engine.search({ kinds: ['guard'] }).items
  assert.equal(guard.senderUid, '30001')
  assert.equal(guard.amountRmb, 0)
  assert.equal(engine.getUidFootprint('30001')?.totalAmountRmb, 0)
})

test('isolates hot-room comment floods from quiet rooms and protects high-value ledger, UID footprint, 10s energy, and ±30s context', () => {
  const engine = createDDEventEngine()
  const baseTs = 1700000100000

  // Room 1001 receives a ¥1000 SC early, Room 1002 receives a quiet comment + cross-room UID activity
  engine.ingestCommand('1001', {
    cmd: 'SUPER_CHAT_MESSAGE',
    data: {
      id: 9901,
      uid: 888123,
      price: 1000,
      message: '早期千元SC不能被冲走',
      start_time: Math.floor(baseTs / 1000),
      end_time: Math.floor(baseTs / 1000) + 600,
      user_info: { uname: '跨房DD王' },
    },
  }, baseTs)

  engine.ingestCommand('1002', {
    cmd: 'INTERACT_WORD',
    data: { uid: 888123, uname: '跨房DD王', msg_type: 1 },
  }, baseTs + 2000)

  engine.ingestCommand('1002', {
    cmd: 'DANMU_MSG',
    info: [[], '安静直播间的关键弹幕', [888123, '跨房DD王']],
  }, baseTs + 4000)

  // Flood room 1001 with 4,500 ordinary danmaku (exceeding per-room 4,000 ring buffer)
  for (let i = 0; i < 4500; i++) {
    engine.ingestCommand('1001', {
      cmd: 'DANMU_MSG',
      info: [[], `刷屏弹幕 ${i}`, [100000 + (i % 50), `观众${i % 50}`]],
    }, baseTs + 10_000 + i * 5)
  }

  // Quiet room 1002 message is completely intact
  const quietHits = engine.search({ q: '安静直播间的关键弹幕' })
  assert.equal(quietHits.items.length, 1)
  assert.equal(quietHits.items[0].roomId, '1002')

  // Early ¥1000 SC in room 1001 is still preserved in valueLedger
  const bigValueHits = engine.search({ q: '¥>=500' })
  assert.equal(bigValueHits.items.length, 1)
  assert.equal(bigValueHits.items[0].text, '早期千元SC不能被冲走')

  // Cross-room UID footprint aggregates both rooms 1001 and 1002 accurately
  const footprint = engine.getUidFootprint('888123')!
  assert.ok(footprint)
  assert.equal(footprint.totalAmountRmb, 1000)
  assert.equal(footprint.totalDanmakuCount, 1)
  assert.equal(footprint.rooms.length, 2)

  // 10s energy buckets reflect paid peak and danmaku surge
  const energy1001 = engine.getRoomEnergy('1001')
  assert.ok(energy1001.length >= 2)
  assert.equal(energy1001[0].paidAmountRmb, 1000)
  assert.equal(energy1001[0].peakTier, 'S')

  // ±30s context around room 1002 comment returns chronological items in window
  const snapshot = engine.getInitialSnapshot(['1001'], new Set())
  assert.equal(snapshot.recentByRoom['1001'].length, 120)
  assert.equal(snapshot.countsByRoom['1001'], 4501)
  assert.equal(snapshot.paidTotalsByRoom['1001'], 1000)

  const ctx = engine.getContextWindow({ roomId: '1002', at: baseTs + 4000, windowMs: 30_000 })
  assert.equal(ctx.items.length, 2)
  assert.equal(ctx.items[0].kind, 'entry')
  assert.equal(ctx.items[1].kind, 'danmaku')
})

test('energy delivery stays scoped to the source room if a viewer edits its snapshot', t => {
  const engine = createDDEventEngine()
  const controller = new AbortController()
  t.after(() => controller.abort())
  const recipients: string[] = []
  for (const room of ['1001', '1002', '1001']) {
    engine.subscribeViewer([room], new Set(), () => {}, {
      onEvents() {},
      onMarker() {},
      onRoomState() {},
      onEnergy(bucket) {
        recipients.push(room)
        bucket.roomId = '1002'
      },
    }, controller.signal)
  }

  engine.ingestCommand('1001', { cmd: 'DANMU_MSG', info: [[], '测试', [30001, '观众']] })
  assert.deepEqual(recipients, ['1001', '1001'])
  assert.equal(engine.getRoomEnergy('1001')[0].roomId, '1001')
})

test('keeps the last room tap through reconnect and snapshots changes made during the gap', () => {
  const engine = createDDEventEngine()
  const first = new AbortController()
  const next = new AbortController()
  let capture: { sink: Parameters<Parameters<typeof engine.subscribeViewer>[2]>[1]; signal: AbortSignal } | undefined
  let opens = 0
  const subscribe: Parameters<typeof engine.subscribeViewer>[2] = (_room, sink, signal) => {
    opens++
    capture = { sink, signal }
  }
  const handlers = { onEvents() {}, onEnergy() {}, onMarker() {}, onRoomState() {} }
  engine.subscribeViewer(['1001'], new Set(), subscribe, handlers, first.signal)
  const tap = capture!
  first.abort()
  assert.equal(tap.signal.aborted, false)
  tap.sink.event?.({ cmd: 'DANMU_MSG', kind: 'comment', payload: { cmd: 'DANMU_MSG', info: [[], '断线期间', [30001, '观众']] } })
  const marker = engine.addMarker({ roomId: '1001', label: '重连前' })
  const replay = engine.getReplaySince(0, ['1001'], new Set())
  assert.equal(replay.events[0]?.text, '断线期间')
  assert.equal(replay.countsByRoom['1001'], 1)
  assert.equal(replay.energy['1001'][0]?.danmakuCount, 1)
  assert.deepEqual(replay.markers, [marker])
  engine.subscribeViewer(['1001'], new Set(), subscribe, handlers, next.signal)
  assert.equal(opens, 1)
  next.abort()
})

test('exposes /api/dd/live/engine/* SSE stream, afterSeq replay, compound search, context, UID profile, and markers', async t => {
  const sinks = new Map<string, Parameters<NonNullable<Parameters<typeof createLiveMiddleware>[0]>>[1]>()
  const middleware = createLiveMiddleware((roomId, sink) => {
    sinks.set(roomId, sink)
    sink.state({ roomId, phase: 'joined' })
  })
  const base = await backendHttp(t, middleware)

  const streamAbort = new AbortController()
  t.after(() => streamAbort.abort())
  const sseRes = await fetch(`${base}engine/stream?rooms=9001,9002&highlightUids=777001`, {
    signal: streamAbort.signal,
  })
  assert.equal(sseRes.status, 200)
  const reader = sseRes.body!.pipeThrough(new TextDecoderStream()).getReader()

  let raw = ''
  while (!raw.includes('event: snapshot\n')) {
    const step = await reader.read()
    assert.ok(!step.done)
    raw += step.value
  }

  // Emit live events into upstream sinks
  const sink9001 = sinks.get('9001')!
  const sink9002 = sinks.get('9002')!
  sink9001.event!({
    cmd: 'DANMU_MSG',
    kind: 'comment',
    payload: { cmd: 'DANMU_MSG', info: [[], '盯防人员第一句', [777001, '重点目标']] },
  })
  sink9002.event!({
    cmd: 'SUPER_CHAT_MESSAGE',
    kind: 'superchat',
    payload: {
      cmd: 'SUPER_CHAT_MESSAGE',
      data: { id: 501, uid: 777001, price: 200, message: '跨房二百SC', user_info: { uname: '重点目标' } },
    },
  })

  while (!raw.includes('跨房二百SC')) {
    const step = await reader.read()
    assert.ok(!step.done)
    raw += step.value
  }

  // Search via HTTP
  const searchRes = await fetch(`${base}engine/search?q=${encodeURIComponent('¥>=100')}`)
  assert.equal(searchRes.status, 200)
  const searchBody = await searchRes.json() as { items: { text: string; seq: number }[] }
  assert.equal(searchBody.items.length, 1)
  assert.equal(searchBody.items[0].text, '跨房二百SC')
  const scSeq = searchBody.items[0].seq

  // Context via HTTP
  const ctxRes = await fetch(`${base}engine/context?roomId=9002&seq=${scSeq}&windowMs=30000`)
  assert.equal(ctxRes.status, 200)
  const ctxBody = await ctxRes.json() as { items: { text: string }[] }
  assert.equal(ctxBody.items.length, 1)

  // UID Footprint via HTTP
  const uidRes = await fetch(`${base}engine/uid/777001`)
  assert.equal(uidRes.status, 200)
  const uidBody = await uidRes.json() as { found: boolean; footprint: { totalAmountRmb: number; rooms: unknown[] } }
  assert.equal(uidBody.found, true)
  assert.equal(uidBody.footprint.totalAmountRmb, 200)
  assert.equal(uidBody.footprint.rooms.length, 2)

  // Create and list timeline markers
  const postMarker = await fetch(`${base}engine/markers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId: '9002', triggerSeq: scSeq, label: '二百SC高光点' }),
  })
  assert.equal(postMarker.status, 201)
  const createdMarker = await postMarker.json() as { marker: { id: string; label: string } }
  assert.equal(createdMarker.marker.label, '二百SC高光点')

  const listMarkers = await fetch(`${base}engine/markers?roomId=9002`)
  const markersBody = await listMarkers.json() as { markers: { id: string }[] }
  assert.equal(markersBody.markers.length, 1)

  // Reconnect with afterSeq=1 replays only seq > 1
  const replayAbort = new AbortController()
  t.after(() => replayAbort.abort())
  const replayRes = await fetch(`${base}engine/stream?rooms=9001,9002&afterSeq=1`, { signal: replayAbort.signal })
  const replayReader = replayRes.body!.pipeThrough(new TextDecoderStream()).getReader()
  let replayText = ''
  while (!replayText.includes('event: replay\n')) {
    const step = await replayReader.read()
    assert.ok(!step.done)
    replayText += step.value
  }
  assert.match(replayText, /跨房二百SC/)
  assert.doesNotMatch(replayText, /盯防人员第一句/)

  const delMarker = await fetch(`${base}engine/markers?id=${encodeURIComponent(createdMarker.marker.id)}`, {
    method: 'DELETE',
  })
  assert.equal(delMarker.status, 200)
  await reader.cancel()
  await replayReader.cancel()
})

test('retains event indexes and markers per authenticated account while sharing upstream room subscriptions', async t => {
  const sinks = new Map<string, Parameters<NonNullable<Parameters<typeof createLiveMiddleware>[0]>>[1]>()
  const opens = new Map<string, number>()
  const base = await backendHttp(t, createLiveMiddleware((roomId, sink) => {
    opens.set(roomId, (opens.get(roomId) ?? 0) + 1)
    sinks.set(roomId, sink)
  }, {
    requireLogin: true,
    async verifySession(cookie) {
      const id = cookie?.match(/^test=(alpha|beta)$/)?.[1]
      return id ? { status: 200, user: { id, name: id } } : { status: 401 }
    },
  }))

  const headers = (id: string) => ({ Cookie: `test=${id}`, 'X-DD-Account': id })
  const abort = new AbortController()
  t.after(() => abort.abort())
  const alpha = await fetch(`${base}engine/stream?rooms=9011,9012&highlightUids=777001`, { headers: headers('alpha'), signal: abort.signal })
  const beta = await fetch(`${base}engine/stream?rooms=9011`, { headers: headers('beta'), signal: abort.signal })
  assert.equal(alpha.status, 200)
  assert.equal(beta.status, 200)
  assert.equal(opens.get('9011'), 1)
  assert.equal(opens.get('9012'), 1)
  const staleStream = await fetch(`${base}engine/stream?rooms=9011&account=alpha`, { headers: { Cookie: 'test=beta' } })
  assert.equal(staleStream.status, 409)
  const comment = { cmd: 'DANMU_MSG', kind: 'comment' as const, payload: { cmd: 'DANMU_MSG', info: [[], '场次索引甲', [777001, '观众']] } }
  sinks.get('9012')!.event?.(comment)
  const alphaSearch = await (await fetch(`${base}engine/search?q=场次索引甲`, { headers: headers('alpha') })).json() as { items: { roomId: string; isWatchedUid?: boolean }[] }
  const betaSearch = await (await fetch(`${base}engine/search?q=场次索引甲`, { headers: headers('beta') })).json() as { items: unknown[] }
  assert.equal(alphaSearch.items[0]?.roomId, '9012')
  assert.equal(Boolean(alphaSearch.items[0]?.isWatchedUid), false)
  assert.deepEqual(betaSearch.items, [])

  const created = await fetch(`${base}engine/markers`, {
    method: 'POST', headers: { ...headers('alpha'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId: '9011', label: '甲的工作台打点' }),
  })
  assert.equal(created.status, 201)
  const { marker } = await created.json() as { marker: { id: string } }
  const markerUrl = `${base}engine/markers?id=${encodeURIComponent(marker.id)}`
  const listBeta = await fetch(`${base}engine/markers`, { headers: headers('beta') })
  assert.deepEqual(await listBeta.json(), { markers: [] })
  const staleDelete = await fetch(markerUrl, { method: 'DELETE', headers: { ...headers('beta'), 'X-DD-Account': 'alpha' } })
  assert.equal(staleDelete.status, 409)
  const betaDelete = await fetch(markerUrl, { method: 'DELETE', headers: headers('beta') })
  assert.deepEqual(await betaDelete.json(), { ok: false })
  const alphaDelete = await fetch(markerUrl, { method: 'DELETE', headers: headers('alpha') })
  assert.deepEqual(await alphaDelete.json(), { ok: true })
  await Promise.all([alpha.body?.cancel(), beta.body?.cancel()])
})

test('preserves >2^53 numeric UIDs via wireJSON and user.base.name across event types and UID footprint', () => {
  const engine = createDDEventEngine()
  const bigUid = '9007199254740993'

  // Simulate upstream frame parsed by plain JSON.parse (which loses precision) + raw wireJSON preserved
  const danmuWire = `{"cmd":"DANMU_MSG","info":[[0,1,25,16777215,1700000000,0,0,"",0,0,0,"",0,{},"",{"user":{"uid":${bigUid},"base":{"name":"超大UID观众"}}}],"来自超大UID的弹幕",[${bigUid},""]]}`
  const [dm] = engine.ingestCommand('1001', JSON.parse(danmuWire), 1700000010000, danmuWire)
  assert.equal(dm.sender, '超大UID观众')
  assert.equal(dm.senderUid, bigUid)

  // SuperChat with >2^53 numeric UID passed as raw JSON string
  const scWire = `{"cmd":"SUPER_CHAT_MESSAGE","data":{"id":9007199254740997,"uid":${bigUid},"price":120,"message":"跨房大额留言","user_info":{"uname":""},"uinfo":{"uid":${bigUid},"base":{"name":"超大UID观众"}}}}`
  const [sc] = engine.ingestCommand('1002', scWire, 1700000020000)
  assert.equal(sc.sender, '超大UID观众')
  assert.equal(sc.senderUid, bigUid)
  assert.equal(sc.amountRmb, 120)

  // Guard toast with empty base.name falling back to username + >2^53 numeric UID
  const guardWire = `{"cmd":"USER_TOAST_MSG_V2","data":{"sender_uinfo":{"uid":${bigUid},"base":{"name":""}},"username":"超大UID舰长","guard_info":{"guard_level":3},"pay_info":{"num":1,"price":198000}}}`
  const [guard] = engine.ingestCommand('1002', JSON.parse(guardWire), 1700000030000, guardWire)
  assert.equal(guard.sender, '超大UID舰长')
  assert.equal(guard.senderUid, bigUid)
  assert.equal(guard.amountRmb, 198)

  const fp = engine.getUidFootprint(bigUid)
  assert.ok(fp)
  assert.equal(fp.uid, bigUid)
  assert.equal(fp.rooms.length, 2)
  assert.equal(fp.totalAmountRmb, 318)
  assert.equal(fp.totalDanmakuCount, 1)
  assert.ok(fp.names.includes('超大UID观众'))
})

test('tracks DD SDK room stats metrics, social interactions, avatars, and serves /engine/room-stats', async t => {
  const engine = createDDEventEngine()
  const baseTs = 1700001000000

  engine.ingestCommand('2001', { cmd: 'ONLINE_RANK_COUNT', data: { count: 4812 } }, baseTs)
  engine.ingestCommand('2001', { cmd: 'WATCHED_CHANGE', data: { num: 124500, text_small: '12.4万看过' } }, baseTs + 1000)
  engine.ingestCommand('2001', { cmd: 'LIKE_INFO_V3_UPDATE', data: { click_count: 186000 } }, baseTs + 2000)
  engine.ingestCommand('2001', { cmd: 'ROOM_REAL_TIME_MESSAGE_UPDATE', data: { fans: 942000 } }, baseTs + 3000)
  engine.ingestCommand('2001', { cmd: 'ROOM_REAL_TIME_MESSAGE_UPDATE', data: { fans: 942128 } }, baseTs + 4000)
  engine.ingestCommand('2001', {
    cmd: 'ROOM_CHANGE',
    data: { title: '深夜不插电歌回', parent_area_name: '虚拟主播', area_name: '唱歌' },
  }, baseTs + 5000)

  const [dm] = engine.ingestCommand('2001', {
    cmd: 'DANMU_MSG',
    info: [
      [0, 1, 25, 16777215, 1700001006, 0, 0, '', 0, 0, 0, '', 0, {}, '', {
        user: { uid: 3001, base: { name: '清唱听众', face: 'https://i0.hdslb.com/bfs/face/test-user.jpg' } },
      }],
      '好听！',
      [3001, '清唱听众'],
    ],
  }, baseTs + 6000)
  assert.equal(dm.senderAvatar, 'https://i0.hdslb.com/bfs/face/test-user.jpg')

  const [entryEv] = engine.ingestCommand('2001', {
    cmd: 'INTERACT_WORD',
    data: { msg_type: 1, uid: 3002, uname: '进场水友', face: 'https://i0.hdslb.com/bfs/face/entry-user.jpg' },
  }, baseTs + 7000)
  assert.equal(entryEv.kind, 'entry')
  assert.equal(entryEv.text, '进入直播间')
  assert.equal(entryEv.senderAvatar, 'https://i0.hdslb.com/bfs/face/entry-user.jpg')

  const [combo] = engine.ingestCommand('2001', {
    cmd: 'DM_INTERACTION',
    data: { data: JSON.stringify({ combo: [{ content: '好听', cnt: 36 }] }) },
  }, baseTs + 8000)
  assert.equal(combo.kind, 'room')
  assert.equal(combo.text, '弹幕连击「好听」×36')

  engine.ingestCommand('2001', {
    cmd: 'SUPER_CHAT_MESSAGE',
    data: { id: 9101, uid: 3001, price: 500, message: '五百支持', user_info: { uname: '清唱听众', face: 'https://i0.hdslb.com/bfs/face/test-user.jpg' } },
  }, baseTs + 9000)

  const stats = engine.getRoomStats('2001')
  assert.equal(stats.title, '深夜不插电歌回')
  assert.equal(stats.areaName, '虚拟主播 / 唱歌')
  assert.equal(stats.titleChangeCount, 1)
  assert.equal(stats.onlineCount, 4812)
  assert.equal(stats.watchedCount, 124500)
  assert.equal(stats.watchedText, '12.4万看过')
  assert.equal(stats.likeCount, 186000)
  assert.equal(stats.fansCount, 942128)
  assert.equal(stats.fansDelta, 128)
  assert.equal(stats.scRmb, 500)
  assert.equal(stats.scCount, 1)
  assert.equal(stats.topPaid[0]?.uid, '3001')
  assert.equal(stats.topPaid[0]?.value, 500)
  assert.equal(stats.topChatters[0]?.uid, '3001')
  assert.equal(stats.topChatters[0]?.value, 1)

  const sinks = new Map<string, Parameters<NonNullable<Parameters<typeof createLiveMiddleware>[0]>>[1]>()
  const middleware = createLiveMiddleware((roomId, sink) => {
    sinks.set(roomId, sink)
    sink.state({ roomId, phase: 'joined' })
  })
  const base = await backendHttp(t, middleware)
  const streamAbort = new AbortController()
  t.after(() => streamAbort.abort())
  const sse = await fetch(`${base}engine/stream?rooms=9010`, { signal: streamAbort.signal })
  assert.equal(sse.status, 200)
  const reader = sse.body!.pipeThrough(new TextDecoderStream()).getReader()
  let chunk = ''
  while (!chunk.includes('event: snapshot\n')) {
    const step = await reader.read()
    assert.ok(!step.done)
    chunk += step.value
  }
  sinks.get('9010')!.event!({ cmd: 'ONLINE_RANK_COUNT', kind: 'audience', payload: { cmd: 'ONLINE_RANK_COUNT', data: { count: 777 } } })
  const statsRes = await fetch(`${base}engine/room-stats?roomId=9010`)
  assert.equal(statsRes.status, 200)
  const statsJson = await statsRes.json() as { roomId: string; onlineCount?: number }
  assert.equal(statsJson.roomId, '9010')
  assert.equal(statsJson.onlineCount, 777)
  await reader.cancel()
})

test('normal comments retain medal, current-room role and RGB through event delivery, replay, search and context', () => {
  const engine = createDDEventEngine()
  const meta: unknown[] = []
  meta[15] = {
    extra: { color: 0 },
    user: { medal_info: { medal_name: '小花', medal_level: 21, guard_level: 1 } },
  }
  const now = Date.now()
  const [event] = engine.ingestCommand('1001', {
    cmd: 'DANMU_MSG', info: [meta, '测试颜色', [1234, '观众'], [], [], [], 0, 3],
  }, now)
  for (const item of [
    event,
    engine.getInitialSnapshot(['1001'], new Set()).recentByRoom['1001'][0],
    engine.getReplaySince(0, ['1001'], new Set()).events[0],
    engine.search({ q: '测试颜色' }).items[0],
    engine.getContextWindow({ roomId: '1001', at: now, windowMs: 30_000 }).items[0],
  ]) {
    assert.equal(item.textColor, 0)
    assert.equal(item.guardLevel, 3)
    assert.deepEqual(item.medal, { name: '小花', level: 21 })
  }
  meta[15] = { user: { base: { is_mystery: true }, medal: { name: '隐藏', level: 32 } } }
  const [masked] = engine.ingestCommand('1001', {
    cmd: 'DANMU_MSG', info: [meta, '匿名', [1234, '观众'], [32, '隐藏'], [], [], 0, 2],
  }, now + 1)
  assert.equal(masked.medal, undefined)
  assert.equal(masked.guardLevel, undefined)
})

test('a same-value revision enriches the original gift and cursor without repeating or unmasking it', () => {
  const engine = createDDEventEngine()
  const send = (extra: Record<string, unknown>) => engine.ingestCommand('333', { cmd: 'SEND_GIFT', data: {
    giftName: '星灯', tid: 'shared', num: 2, coin_type: 'gold', total_coin: 120_000, ...extra,
  } })
  const [first] = send({ sender_uinfo: { uid: 42, anon: { masked: true } } })
  const original = structuredClone(first)
  const rich = { uid: 42, uname: '不应恢复', giftId: 22, batch_combo_id: 'batch-1',
    gift_info: { webp: 'https://i0.hdslb.com/bfs/live/star.webp' } }
  const [update] = send(rich)
  assert.equal(update.id, original.id)
  assert.equal(update.seq, original.seq)
  assert.equal(update.giftId, '22')
  assert.equal(update.batchComboId, 'batch-1')
  assert.equal(update.iconUrl, rich.gift_info.webp)
  assert.equal(update.senderUid, undefined)
  assert.equal(update.sender, undefined)
  assert.ok(update.revision! > original.seq)
  assert.deepEqual(send(rich), [])
  assert.deepEqual(send({}), [])
  assert.deepEqual(engine.getReplaySince(original.seq, ['333'], new Set()).events, [update])
  assert.equal(engine.getRoomStats('333').totalEvents, 1)
  assert.equal(engine.getRoomStats('333').paidTotalRmb, 120)
  const [prize] = send({ giftId: 22, blind_gift: { original_gift_id: 99 } })
  assert.equal(prize.fromBox, true)
  assert.equal(prize.blindBoxName, undefined)
  assert.equal(prize.giftFaceValueRmb, undefined)
  assert.equal(prize.amountRmb, 120)
  assert.equal(engine.getRoomStats('333').giftCount, 1)
})

test('grouped results use the original sequence as anchor even when the next timestamp is rounded down', () => {
  const engine = createDDEventEngine()
  const now = 1_700_000_000_000
  const data = { uid: 10001, giftId: 7101, giftName: '花', num: 1, coin_type: 'gold', total_coin: 60000 }
  const [first] = engine.ingestCommand('1001', { cmd: 'SEND_GIFT', data: { ...data, tid: 'first' } }, now + 100)
  const [chat] = engine.ingestCommand('1001', { cmd: 'DANMU_MSG', info: [[], '插入弹幕', [20001, '观众']] }, now + 200)
  engine.ingestCommand('1001', { cmd: 'SEND_GIFT', data: { ...data, tid: 'next', timestamp: now / 1000 } }, now + 300)
  const rows = engine.search({ groupGifts: true }).items
  assert.deepEqual(rows.map(ev => ev.seq), [chat.seq, first.seq])
  assert.deepEqual(rows[1].giftCombo, { startedAt: now, endedAt: now + 100, count: 2 })
  assert.equal(rows[1].amountRmb, 120)
  assert.equal(engine.search({ groupGifts: true, q: 'sc', kinds: ['gift'] }).totalMatched, 0)
  engine.ingestCommand('1001', { cmd: 'PREPARING', data: {} }, now + 400)
  engine.ingestCommand('1001', { cmd: 'LIVE', data: {} }, now + 500)
  engine.ingestCommand('1001', { cmd: 'SEND_GIFT', data: { ...data, tid: 'new-session' } }, now + 600)
  assert.deepEqual(engine.search({ groupGifts: true, kinds: ['gift'] }).items.map(ev => ev.amountRmb), [60, 120])
})

test('grouped gift search promotes before filtering, folds only free gifts and pages at the original anchor', () => {
  const engine = createDDEventEngine()
  const now = Date.now()
  function send(i: number, data: Record<string, unknown>, id = '1001') {
    return engine.ingestCommand(id, { cmd: 'SEND_GIFT', data: {
      uid: 10001, giftId: 7101, giftName: '灯牌', num: 1, tid: 't' + i, coin_type: 'gold', total_coin: 60000, ...data,
    } }, now + i)[0]!
  }
  const first = send(1, {})
  const free = send(2, { uid: 10002, coin_type: 'silver', giftName: '免费', giftId: 7102 })
  const unknown = send(3, { total_coin: 'bad' })
  const latest = send(4, {})
  send(1, {}, '1002')
  const query = { rooms: ['1001'], groupGifts: true, foldFreeGifts: true }
  const high = engine.search({ ...query, minAmount: 100 })
  assert.equal(high.totalMatched, 1)
  assert.equal(high.items[0]?.seq, first.seq)
  assert.equal(high.items[0]?.tier, 'A')
  assert.equal(high.items[0]?.amountRmb, 120)
  assert.equal(high.items[0]?.quantity, 2)
  assert.equal(high.items[0]?.tid, undefined)
  assert.deepEqual(high.items[0]?.giftCombo, { startedAt: now + 1, endedAt: now + 4, count: 2 })
  const page = engine.search({ ...query, limit: 1 })
  assert.equal(page.totalMatched, 2)
  assert.equal(page.items[0]?.id, unknown.id)
  assert.equal(engine.search({ ...query, limit: 1, beforeSeq: unknown.seq }).items[0]?.id, first.id)
  assert.equal(engine.search({ ...query, highlightUids: new Set(['10002']) }).totalMatched, 3)
  assert.equal(engine.search({ rooms: ['1001'], minAmount: 100 }).totalMatched, 0)
  assert.equal(engine.search({ rooms: ['1001'] }).totalMatched, 4)
  assert.equal(engine.search({ groupGifts: true }).totalMatched, 4)
  const context = engine.getContextWindow({ roomId: '1001', seq: first.seq, windowMs: 30_000 })
  assert.deepEqual(context.items.map(e => e.id).sort(), [first, free, unknown, latest].map(e => e.id).sort())
  assert.equal(engine.getRoomStats('1001').paidTotalRmb, 120)
  assert.equal(engine.getRoomStats('1001').paidCount, 2)
  assert.equal(engine.getUidFootprint('10001')?.totalAmountRmb, 180)
  assert.equal(engine.getRoomSnapshot(['1001']).countsByRoom['1001'], 4)
})

test('initial snapshot can restore a combo older than the mixed chat and high-value windows', () => {
  const engine = createDDEventEngine()
  const now = Date.now()
  for (let i = 0; i < 100; i++) {
    engine.ingestCommand('1001', { cmd: 'SEND_GIFT', data: {
      giftId: 71, giftName: '灯牌', tid: 'lamp' + i, uname: '观众', uid: 10002,
      coin_type: 'gold', total_coin: 100, num: 1,
    } }, now + i)
  }
  for (let i = 0; i < 200; i++) {
    engine.ingestCommand('1001', { cmd: 'DANMU_MSG', info: [[0, 1, 25, 16777215, now], '评论' + i, [10003, '用户']] }, now + 100 + i)
  }
  const initial = engine.getInitialSnapshot(['1001'], new Set())
  assert.equal(initial.recentByRoom['1001'].filter(ev => ev.kind === 'gift').length, 0)
  assert.equal(initial.recentGifts?.length, 100)
  assert.equal(engine.search({ groupGifts: true, minAmount: 10 }).items[0]?.quantity, 100)
  assert.equal(initial.paidTotalsByRoom['1001'], 10)
})

test('quiet room orders are still idempotent when another room exhausts the shared transaction window', () => {
  const engine = createDDEventEngine()
  const paid = { cmd: 'SEND_GIFT', data: { num: 1, uid: 1234, tid: 'quiet', giftName: '灯牌', coin_type: 'gold', total_coin: 60000 } }
  engine.ingestCommand('1001', paid)
  for (let i = 0; i < 20001; i++) engine.ingestCommand('1002', {
    cmd: 'SEND_GIFT', data: { num: 1, tid: 'flood' + i, giftName: '小礼', coin_type: 'silver' },
  })
  assert.equal(engine.ingestCommand('1001', paid).length, 0)
  assert.equal(engine.getRoomStats('1001').paidTotalRmb, 60)
  assert.equal(engine.getUidFootprint('1234')?.totalAmountRmb, 60)
})
