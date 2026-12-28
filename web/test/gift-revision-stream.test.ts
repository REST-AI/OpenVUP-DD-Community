import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { DDEventClientStore } from '../src/dd-event-client-store.ts'
import { backendHttp } from './backend-http.ts'

async function giftStream(t: TestContext, rooms = '1001') {
  type Sink = Parameters<NonNullable<Parameters<typeof createLiveMiddleware>[0]>>[1]
  const sinks = new Map<string, Sink>()
  const base = await backendHttp(t, createLiveMiddleware((id, current) => { sinks.set(id, current) }))
  const stop = new AbortController()
  t.after(() => stop.abort())
  async function stream(after = 0) {
    const response = await fetch(`${base}engine/stream?rooms=${rooms}&afterSeq=${after}`, {
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]),
    })
    assert.equal(response.status, 200)
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    let pending = ''
    return async (event: string) => {
      while (true) {
        const end = pending.indexOf('\n\n')
        if (end < 0) {
          const next = await reader.read()
          assert.equal(next.done, false)
          pending += next.value
          continue
        }
        const message = pending.slice(0, end)
        pending = pending.slice(end + 2)
        const prefix = `event: ${event}\ndata: `
        if (message.startsWith(prefix)) return JSON.parse(message.slice(prefix.length))
      }
    }
  }

  function send(data: Record<string, unknown>, id = '1001') {
    const sink = sinks.get(id)
    assert.ok(sink?.event)
    sink.event({ cmd: 'SEND_GIFT', kind: 'gift', payload: { cmd: 'SEND_GIFT', data } })
  }
  const next = await stream()
  const store = new DDEventClientStore()
  store.applySnapshot(await next('snapshot'))
  return { stream, next, store, send }
}

const gift = { giftId: 32132, giftName: '浪漫城堡', num: 1, uid: 30123, tid: 'same-order', coin_type: 'gold' }

test('a second gift envelope updates live and reconnecting clients from the same transaction', async t => {
  const { stream, next, store, send } = await giftStream(t)
  send({ ...gift, total_coin: 15_000 })
  store.applyLiveEvents(await next('events'))
  const original = store.getSnapshot().mergedEvents[0]
  assert.equal(original.tier, 'B')
  send({ ...gift, total_coin: 15_000, price: 2_233_000, blind_gift: { original_gift_name: '心动盲盒' } })
  store.applyReplay(await next('replay'))
  const live = store.getSnapshot()
  assert.equal(live.mergedEvents.length, 1)
  assert.equal(live.mergedEvents[0].seq, original.seq)
  assert.equal(live.pulsesByRoom['1001'].event.tier, 'S')
  assert.equal(live.paidTotalsByRoom['1001'], 15)
  assert.equal(live.countsByRoom['1001'], 1)
  const resumed = await stream(original.seq)
  const replay = await resumed('replay')
  assert.deepEqual(replay.events, live.mergedEvents)
  assert.equal(replay.latestSeq, live.latestSeq)
  assert.equal(replay.roomStats['1001'].paidTotalRmb, 15)
})

test('same-batch revisions advance the cursor once per order without resending unrelated room histories', async t => {
  const { stream, next, store, send } = await giftStream(t, '1001,1002,1003,1004')
  send({ ...gift, total_coin: 150_000 }, '1002')
  store.applyLiveEvents(await next('events'))
  const before = store.getSnapshot().latestSeq
  for (let i = 0; i < 120; i++) {
    const first = { ...gift, tid: 'order-' + i, price: 5_000 }
    send(first)
    send({ ...first, total_coin: 1_000, batch_combo_id: 'burst' })
  }
  let cursor = before
  let count = 0
  while (count < 120) {
    const patch = await next('replay')
    assert.deepEqual(Object.keys(patch.roomStats), ['1001'])
    assert.equal(patch.energy, undefined)
    assert.equal(patch.markers, undefined)
    assert.ok(patch.events.length > 0)
    for (const event of patch.events) {
      assert.equal(event.seq, ++cursor)
      assert.equal(event.revision, ++cursor)
      assert.equal(event.tid, 'order-' + count++)
      assert.equal(event.batchComboId, 'burst')
      assert.equal(event.amountRmb, 1)
    }
    assert.equal(patch.latestSeq, cursor)
    store.applyReplay(patch)
  }
  const result = store.getSnapshot()
  assert.equal(count, 120)
  assert.equal(result.countsByRoom['1001'], 120)
  assert.equal(result.paidTotalsByRoom['1001'], 120)
  assert.equal(result.roomStatsByRoom['1001'].giftRmb, 120)
  assert.equal(result.paidTotalsByRoom['1002'], 150)
  assert.equal(result.pulsesByRoom['1001'].event.quantity, 120)
  const resume = await stream(cursor - 1)
  const tail = await resume('replay')
  assert.equal(tail.events.length, 1)
  assert.equal(tail.events[0].revision, cursor)
  assert.equal(tail.events[0].tid, 'order-119')
  assert.equal(tail.latestSeq, cursor)
})
