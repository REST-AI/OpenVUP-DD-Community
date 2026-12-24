import assert from 'node:assert/strict'
import test from 'node:test'
import { createDDFocusBus, parseDDFocusBusMessage, type BroadcastChannelLike } from '../src/dd-focus-bus.ts'
import { DDEventClientStore } from '../src/dd-event-client-store.ts'
import type { DDEvent } from '../src/dd-events.ts'

test('focus bus exchanges validated rooms-sync, focus-request, studio-request, and uid-watch-sync without self-echo', () => {
  const peers = new Set<(data: unknown) => void>()
  const makeChannel = (): BroadcastChannelLike => {
    let handler: ((ev: { data: unknown }) => void) | null = null
    const listener = (data: unknown) => handler?.({ data })
    peers.add(listener)
    return {
      set onmessage(fn: ((ev: { data: unknown }) => void) | null) {
        handler = fn
      },
      postMessage(data: unknown) {
        for (const peer of peers) {
          if (peer !== listener) peer(data)
        }
      },
      close() {
        peers.delete(listener)
      },
    }
  }

  const receivedMain: unknown[] = []
  const receivedSub: unknown[] = []
  const mainBus = createDDFocusBus(msg => receivedMain.push(msg), makeChannel)
  const subBus = createDDFocusBus(msg => receivedSub.push(msg), makeChannel)

  subBus.post({ type: 'hello' })
  assert.equal(receivedMain.length, 1)
  assert.equal(receivedSub.length, 0)

  mainBus.post({
    type: 'rooms-sync',
    biliRooms: [{ id: '9001', name: '主播甲', title: '歌回' }],
    focusedBiliId: '9001',
    workspaceMode: 'wall',
  })
  assert.equal(receivedSub.length, 1)

  subBus.post({ type: 'studio-request', biliRoomId: '9001', anchorSeq: 42, anchorAt: 1700000000000 })
  assert.equal(receivedMain.length, 2)

  subBus.post({ type: 'wall-request' })
  assert.equal(receivedMain.length, 3)
  assert.equal((receivedMain[2] as { type: string }).type, 'wall-request')

  // Rejects invalid room IDs and self-echoes
  assert.equal(parseDDFocusBusMessage({ type: 'focus-request', senderId: 's1', biliRoomId: 'bad-id' }), undefined)
  assert.equal(parseDDFocusBusMessage({ type: 'hello', senderId: 's1' }, 's1'), undefined)

  mainBus.close()
  subBus.close()
})

test('DDEventClientStore tracks pulses with tier priority, in-place SC retraction updates, energy buckets, and markers', () => {
  const store = new DDEventClientStore()
  const now = 1700000000000

  store.applySnapshot({
    latestSeq: 2,
    recentHighValue: [],
    recentByRoom: {},
    energy: {
      '9001': [{ roomId: '9001', bucketStartAt: 1700000000000, danmakuCount: 12, paidAmountRmb: 0, paidCount: 0 }],
    },
    markers: [],
    states: { '9001': { roomId: '9001', phase: 'joined' } },
  })
  assert.equal(store.getSnapshot().latestSeq, 2)
  assert.equal(store.getSnapshot().energyByRoom['9001']?.length, 1)

  const tierB: DDEvent = {
    seq: 3,
    id: 'ev:3',
    roomId: '9001',
    roomSessionId: '9001:s1',
    occurredAt: now,
    kind: 'danmaku',
    tier: 'B',
    amountRmb: 0,
    isPaid: false,
    isWatchedUid: true,
    sender: '盯防对象',
    senderUid: '50001',
    text: '我进来了',
  }
  store.applyLiveEvents([tierB], now)
  assert.equal(store.getSnapshot().pulsesByRoom['9001']?.event.seq, 3)

  // Higher-tier S pulse overrides Tier B pulse; subsequent lower-tier B pulse does NOT overwrite unexpired unacknowledged Tier S!
  const tierS: DDEvent = {
    seq: 4,
    id: 'sc:9001:88',
    roomId: '9001',
    roomSessionId: '9001:s1',
    occurredAt: now + 1000,
    kind: 'superchat',
    tier: 'S',
    amountRmb: 500,
    isPaid: true,
    sender: '金主',
    senderUid: '60001',
    text: '五百元SC',
  }
  store.applyLiveEvents([tierS], now + 1000)
  assert.equal(store.getSnapshot().pulsesByRoom['9001']?.event.id, 'sc:9001:88')
  assert.equal(store.getSnapshot().paidTotalsByRoom['9001'], 500)

  const tierBLater: DDEvent = { ...tierB, seq: 5, id: 'ev:5', occurredAt: now + 2000 }
  store.applyLiveEvents([tierBLater], now + 2000)
  assert.equal(store.getSnapshot().pulsesByRoom['9001']?.event.id, 'sc:9001:88')

  // In-place retraction update with same business id does not double-count paidTotalsByRoom
  store.applyLiveEvents([{ ...tierS, retracted: true }], now + 3000)
  assert.equal(store.getSnapshot().paidTotalsByRoom['9001'], 500)
  assert.equal(store.getSnapshot().recentHighValue.find(e => e.id === 'sc:9001:88')?.retracted, true)

  // Acknowledge clears pulse
  store.acknowledgePulse('9001')
  assert.equal(store.getSnapshot().pulsesByRoom['9001'], undefined)

  store.applyReplay({ latestSeq: 6, events: [], energy: {}, markers: [], paidTotalsByRoom: { '9001': 900 }, countsByRoom: { '9001': 500 } })
  assert.equal(store.getSnapshot().paidTotalsByRoom['9001'], 900)
  assert.equal(store.getSnapshot().countsByRoom['9001'], 500)
  assert.deepEqual(store.getSnapshot().energyByRoom, {})
})

test('blind prize replay keeps face-value highlights and adds only the known settlement once', () => {
  const store = new DDEventClientStore()
  const now = 1700000000000
  const prize: DDEvent = {
    id: 'prize', seq: 1, roomId: '9001', roomSessionId: 'session', occurredAt: now,
    kind: 'gift', text: '星舰', tier: 'S', amountRmb: 15, giftFaceValueRmb: 2233, isPaid: true,
  }
  const unknown: DDEvent = { ...prize, id: 'unknown', seq: 2, amountRmb: 0, giftPaymentUnknown: true, isPaid: false }
  store.applySnapshot({ latestSeq: 1, recentHighValue: [prize], recentByRoom: { '9001': [prize] }, energy: {}, markers: [], states: {} })
  store.applyReplay({ latestSeq: 2, events: [prize, unknown] }, now)
  store.applyLiveEvents([unknown], now)
  const state = store.getSnapshot()
  assert.equal(state.paidTotalsByRoom['9001'], 15)
  assert.equal(state.countsByRoom['9001'], 2)
  assert.equal(state.recentHighValue.length, 2)
  assert.equal(state.pulsesByRoom['9001']?.event.giftFaceValueRmb, 2233)
  assert.equal(state.unreadHighCount, 1)
})

test('a richer copy of a gift promotes the original card without a second contribution or alert', () => {
  const store = new DDEventClientStore()
  const now = Date.now()
  const original: DDEvent = {
    id: 'ev:1', seq: 1, roomId: '9001', roomSessionId: '9001:s1', occurredAt: now,
    kind: 'gift', tier: 'B', amountRmb: 15, isPaid: true, text: '送出 浪漫城堡 ×1',
  }
  store.applyLiveEvents([original], now)
  const revised: DDEvent = { ...original, revision: 2, giftFaceValueRmb: 2233, tier: 'S' }
  store.applyReplay({ latestSeq: 2, events: [revised], paidTotalsByRoom: { '9001': 15 }, countsByRoom: { '9001': 1 } }, now + 50)
  store.applyLiveEvents([original, revised], now + 100)
  const snapshot = store.getSnapshot()
  assert.equal(snapshot.latestSeq, 2)
  assert.deepEqual(snapshot.mergedEvents, [revised])
  assert.deepEqual(snapshot.recentHighValue, [revised])
  assert.equal(snapshot.unreadHighCount, 1)
  assert.equal(snapshot.pulsesByRoom['9001'].event.tier, 'S')
  assert.equal(snapshot.paidTotalsByRoom['9001'], 15)
  assert.equal(snapshot.countsByRoom['9001'], 1)
})

test('late updates keep room chronology and only clear the revised unread gift', () => {
  const store = new DDEventClientStore()
  const now = Date.now()
  const gift: DDEvent = { id: 'ev:1', seq: 1, roomId: '9001', roomSessionId: '9001:s1', occurredAt: now,
    kind: 'gift', tier: 'S', isPaid: true, amountRmb: 500, text: '礼物' }
  store.applyLiveEvents([gift, { ...gift, id: 'ev:2', seq: 2 }], now)
  const chat: DDEvent = { ...gift, kind: 'danmaku', tier: 'C', isPaid: false, amountRmb: 0 }
  store.applyLiveEvents(Array.from({ length: 270 }, (_, i) => ({ ...chat, id: 'ev:' + (i + 3), seq: i + 3 })), now)
  store.applyLiveEvents([{ ...gift, revision: 273, giftFaceValueRmb: 2, tier: 'B' }], now)
  assert.equal(store.getSnapshot().eventsByRoom['9001'][0].seq, 272)
  assert.equal(store.getSnapshot().eventsByRoom['9001'].some(row => row.id === gift.id), false)
  assert.equal(store.getSnapshot().unreadHighCount, 1)
  store.clearUnreadHighCount()
  store.applyLiveEvents([{ ...gift, id: 'ev:274', seq: 274 }], now)
  store.applyLiveEvents([{ ...gift, id: 'ev:2', seq: 2, revision: 275, giftFaceValueRmb: 2, tier: 'B' }], now)
  assert.equal(store.getSnapshot().unreadHighCount, 1)
})
