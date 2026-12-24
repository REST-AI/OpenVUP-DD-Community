import assert from 'node:assert/strict'
import test from 'node:test'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { DDEventClientStore } from '../src/dd-event-client-store.ts'
import { backendHttp } from './backend-http.ts'

test('a second gift envelope updates live and reconnecting clients from the same transaction', async t => {
  let sink: Parameters<NonNullable<Parameters<typeof createLiveMiddleware>[0]>>[1] | undefined
  const base = await backendHttp(t, createLiveMiddleware((_id, current) => { sink = current }))
  const stop = new AbortController()
  t.after(() => stop.abort())
  async function stream(after = 0) {
    const response = await fetch(`${base}engine/stream?rooms=1001&afterSeq=${after}`, {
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

  const next = await stream()
  const store = new DDEventClientStore()
  store.applySnapshot(await next('snapshot'))
  const gift = { giftId: 32132, giftName: '浪漫城堡', num: 1, uid: 30123, tid: 'same-order', coin_type: 'gold' }
  function send(data: typeof gift & Record<string, unknown>) {
    assert.ok(sink?.event)
    sink.event({ cmd: 'SEND_GIFT', kind: 'gift', payload: { cmd: 'SEND_GIFT', data } })
  }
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
