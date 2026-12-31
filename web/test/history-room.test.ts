import assert from 'node:assert/strict'
import test from 'node:test'
import { createDDEventEngine } from '../server/dd-event-engine.ts'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { readAnchor } from '../src/anchor-search.ts'
import { historyRoomName } from '../src/history-room.ts'
import { nextAutoJoinWall, type AutoJoinRoom } from '../src/auto-join.ts'
import { roomLabels } from '../src/danmaku-setup.ts'
import { backendHttp } from './backend-http.ts'

const a = { id: '9001', ownerUid: '10001', name: '电台North', title: '当晚标题', live: true, playback: 'local' }
const b = { ...a, id: '9002', ownerUid: '10002' }
const sc = (id: number) => ({
  cmd: 'SUPER_CHAT_MESSAGE',
  data: { id, uid: 30001, price: 30, message: '晚好', user_info: { uname: '听众' } },
})

test('the history label prefers an active alias, then recorded host, then a compatible following', () => {
  const row = { roomId: a.id, roomSource: { name: a.name, ownerUid: a.ownerUid } }
  const followed = new Map([[a.id, { ...a, name: '关注名' }]])
  assert.equal(historyRoomName(row, { ...a, name: '别名' }, followed), '别名')
  assert.equal(historyRoomName(row, { ...a, name: '房间 2' }), '房间 2')
  assert.equal(historyRoomName(row, { ...a, name: '错误', ownerUid: b.ownerUid }), a.name)
  assert.equal(historyRoomName(row, { ...b, name: '不同房间' }), a.name)
  for (const name of ['', '  ', '关注的主播', '直播间 9001', '房 9001', a.id]) {
    assert.equal(historyRoomName(row, { ...a, name }, followed), a.name)
    assert.equal(historyRoomName({ roomId: a.id, roomSource: { name } }, undefined, followed), '关注名')
  }
  const noName = { roomId: a.id, roomSource: { ownerUid: a.ownerUid } }
  const wrong = readAnchor({ ...b, id: a.id, name: '同房号但不同 UID' })!
  assert.equal(historyRoomName(noName, undefined, new Map([[a.id, wrong]])), '房 9001')
  assert.equal(historyRoomName({ roomId: b.id }, undefined, followed), '房 9002')
})

test('ending or rotating an auto-joined slot removes it from subscriptions, not from history', () => {
  const engine = createDDEventEngine()
  engine.rememberRoom(a)
  engine.rememberRoom(b)
  const [one] = engine.ingestCommand(a.id, sc(1))
  const [two] = engine.ingestCommand(b.id, sc(2))
  const initial = { rooms: [{ id: 'a', bili: a, autoJoinOrder: 1 }], handled: new Set([a.id]), order: 1 }
  for (const live of [false, true]) {
    const next = nextAutoJoinWall<AutoJoinRoom>(initial, new Set([a.id, b.id]), { [a.id]: live, [b.id]: true },
      [b], { rooms: 1, bili: 1 }, (bili, autoJoinOrder) => ({ id: 'b', bili, autoJoinOrder }))
    const labels = roomLabels(next.rooms.map(r => r.bili!), {})
    assert.deepEqual([...labels.keys()], [b.id])
    const search = engine.search({ q: 'SC room:电台north', groupGifts: true })
    assert.deepEqual(search.items.map(ev => [ev.roomId, ev.seq, ev.amountRmb]), [[b.id, two.seq, 30], [a.id, one.seq, 30]])
    assert.equal(historyRoomName(search.items[1], labels.get(a.id)), a.name)
    assert.deepEqual(engine.search({ q: 'SC', rooms: [...labels.keys()] }).items.map(e => e.seq), [two.seq])
    assert.deepEqual(engine.getInitialSnapshot([...labels.keys()], new Set()).recentHighValue.map(e => e.seq), [two.seq])
  }
  assert.equal(engine.search({ q: '房间:电台North 晚好' }).totalMatched, 2)
  assert.equal(engine.search({ q: '电台North' }).totalMatched, 0)
  assert.equal(engine.search({ q: 'room:9001 SC' }).items[0].seq, one.seq)
  assert.equal(engine.search({ q: 'room:当晚标题' }).totalMatched, 0)
  const fp = engine.getUidFootprint('30001')!
  assert.deepEqual(fp.rooms.map(room => historyRoomName(room)), [a.name, b.name])
  assert.equal(fp.totalAmountRmb, 60)
})

test('late channel metadata repairs a gap without renaming retained SCs, markers or UID events', () => {
  const engine = createDDEventEngine()
  const [first] = engine.ingestCommand(a.id, sc(31))
  engine.rememberRoom(a)
  for (const name of ['', '关注的主播', '房 9001']) engine.rememberRoom({ ...a, name })
  assert.equal(engine.search({ q: 'SC' }).items[0].roomSource?.name, a.name)
  assert.equal(engine.getUidFootprint('30001')!.rooms[0].roomSource?.name, a.name)
  engine.ingestCommand(a.id, { cmd: 'PREPARING' })
  engine.rememberRoom({ ...a, name: '第二场' })
  engine.ingestCommand(a.id, { cmd: 'LIVE' })
  const [second] = engine.ingestCommand(a.id, sc(32))
  assert.notEqual(first.roomSessionId, second.roomSessionId)
  assert.equal(engine.addMarker({ roomId: a.id, triggerSeq: first.seq })?.roomSource?.name, a.name)
  engine.rememberRoom({ ...a, ownerUid: b.ownerUid, name: '' })
  const [third] = engine.ingestCommand(a.id, sc(33))
  assert.equal(third.roomSource?.name, undefined)
  engine.rememberRoom({ ...a, ownerUid: b.ownerUid, name: '另一位主播' })
  for (let n = 1; n <= 513; n++) engine.rememberRoom({ id: String(n), name: '其他频道' })
  const fp = engine.getUidFootprint('30001')!
  assert.deepEqual(fp.recentEvents.map(ev => historyRoomName(ev)), ['另一位主播', '第二场', a.name])
  assert.deepEqual(engine.search({ q: 'SC' }).items.map(ev => historyRoomName(ev)), ['另一位主播', '第二场', a.name])
  assert.equal(engine.search({ q: 'room:第二场 SC' }).items[0].seq, second.seq)
  assert.equal(engine.getContextWindow({ roomId: a.id, seq: first.seq }).items[0].roomSource?.name, a.name)
})

test('a UID footprint projects every room for the current viewer without retaining their watch state', () => {
  const engine = createDDEventEngine()
  engine.rememberRoom(a)
  engine.rememberRoom(b)
  engine.ingestCommand(a.id, sc(30))
  engine.ingestCommand(b.id, sc(31))
  const uid = '30001'
  const watched = new Set([uid])
  const first = engine.getUidFootprint(uid, watched)!
  watched.clear()
  const second = engine.getUidFootprint(uid, watched)!
  assert.deepEqual(first.recentEvents.map(e => [e.roomId, e.isWatchedUid]), [[b.id, true], [a.id, true]])
  assert.deepEqual(second.recentEvents.map(e => Boolean(e.isWatchedUid)), [false, false])
  assert.deepEqual(second, engine.getUidFootprint(uid))
  assert.deepEqual(engine.getUidFootprint(uid, new Set([uid])), first)
})

test('room search counts each historical name across pages and picks up late metadata on the next query', () => {
  const engine = createDDEventEngine()
  const [first] = engine.ingestCommand(a.id, sc(40))
  const q = 'SC 房间:nORTH'
  assert.equal(engine.search({ q }).totalMatched, 0)
  engine.rememberRoom(a)
  const [second] = engine.ingestCommand(a.id, sc(41))
  engine.rememberRoom({ ...a, name: '电台South' })
  const [renamed] = engine.ingestCommand(a.id, sc(42))
  engine.rememberRoom({ ...b, name: a.name })
  const [third] = engine.ingestCommand(b.id, sc(43))
  const page = engine.search({ q, limit: 2 })
  assert.equal(page.totalMatched, 3)
  assert.deepEqual(page.items.map(e => e.seq), [third.seq, second.seq])
  assert.equal(page.nextBeforeSeq, second.seq)
  assert.deepEqual(engine.search({ q, beforeSeq: page.nextBeforeSeq }).items.map(e => e.seq), [first.seq])
  assert.deepEqual(engine.search({ q, rooms: [a.id], uid: '30001' }).items.map(e => e.seq), [second.seq, first.seq])
  assert.deepEqual(engine.search({ q: 'SC 房间:south' }).items.map(e => e.seq), [renamed.seq])
  assert.deepEqual(engine.search({ q: 'SC 房间:9001' }).items.map(e => e.amountRmb), [30, 30, 30])
})

test('short IDs resolve before the first stream and shared upstream events never import another account’s label', async t => {
  const sinks = new Map<string, Parameters<NonNullable<Parameters<typeof createLiveMiddleware>[0]>>[1]>()
  const base = await backendHttp(t, createLiveMiddleware((roomId, sink) => sinks.set(roomId, sink), {
    requireLogin: true,
    async verifySession(cookie) {
      const id = cookie?.match(/^test=(alpha|beta)$/)?.[1]
      return id ? { status: 200, user: { id, name: id } } : { status: 401 }
    },
    async readChannel(room) {
      assert.equal(room.id, '99')
      return a
    },
  }))
  const abort = new AbortController()
  t.after(() => abort.abort())
  const get = (account: string, path: string) => fetch(base + path, {
    signal: abort.signal, headers: { Cookie: 'test=' + account, 'X-DD-Account': account },
  })
  assert.equal((await get('alpha', 'channels?rooms=99')).status, 200)
  const streams = await Promise.all(['alpha', 'beta'].map(account => get(account, 'engine/stream?rooms=' + a.id)))
  sinks.get(a.id)!.event!({ cmd: 'SUPER_CHAT_MESSAGE', kind: 'superchat', payload: sc(81) })
  for (const account of ['alpha', 'beta']) {
    const result = await (await get(account, 'engine/search?q=SC')).json()
    assert.equal(result.totalMatched, 1)
    assert.equal(result.items[0].roomId, a.id)
    assert.equal(result.items[0].roomSource?.name, account === 'alpha' ? a.name : undefined)
  }
  await Promise.all(streams.map(res => res.body?.cancel()))
})

test('browsing the directory never displaces subscribed or buffered sources or host status', () => {
  const engine = createDDEventEngine()
  engine.rememberRoom(a)
  engine.rememberRoom(b)
  const lifetime = new AbortController()
  const noop = () => {}
  engine.subscribeViewer([b.id], new Set(), noop,
    { onEnergy: noop, onEvents: noop, onRoomState: noop, onMarker: noop }, lifetime.signal)
  engine.ingestCommand(a.id, sc(51))
  for (let n = 1; n <= 600; n++) engine.rememberRoom({ id: String(n), name: '其他频道' })
  for (const room of [a, b]) {
    const [ev] = engine.ingestCommand(room.id, { cmd: 'DANMU_MSG', info: [[], '开播', [room.ownerUid, room.name]] })
    assert.equal(ev.roomSource?.name, room.name)
    assert.equal(ev.isHost, true)
  }
  lifetime.abort()
})

test('a name learned on the next broadcast cannot backfill an anonymous previous session', () => {
  const engine = createDDEventEngine()
  engine.ingestCommand(a.id, sc(61))
  engine.ingestCommand(a.id, { cmd: 'PREPARING' })
  const [offline] = engine.ingestCommand(a.id, { cmd: 'DANMU_MSG', info: [[], '下播后', ['30001', '听众']] })
  const [live] = engine.ingestCommand(a.id, { cmd: 'LIVE' })
  engine.ingestCommand(a.id, { cmd: 'LIVE' })
  engine.ingestCommand(a.id, sc(62))
  engine.rememberRoom({ ...a, name: '电台777' })
  assert.notEqual(offline.roomSessionId, live.roomSessionId)
  assert.equal(historyRoomName(offline), '房 9001')
  assert.equal(historyRoomName(live), '电台777')
  assert.deepEqual(engine.search({ q: 'SC' }).items.map(e => historyRoomName(e)), ['电台777', '房 9001'])
  assert.equal(engine.search({ q: '房:777' }).totalMatched, 0)
  assert.equal(engine.search({ q: '房:电台777 SC' }).totalMatched, 1)
})
