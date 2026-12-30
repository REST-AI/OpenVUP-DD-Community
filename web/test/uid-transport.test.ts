import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { openUidStream, uidRequest, type UidStream } from '../src/uid-transport.ts'
import type { DDEvent } from '../src/dd-events.ts'
import { backendHttp } from './backend-http.ts'

const ids = Array.from({ length: 1024 }, (_, i) => String(10n ** 19n + BigInt(i)))
const full = ids.join(',')
const first = ids[0]
const tail = ids.at(-1)!

function next(stream: UidStream, event: string) {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Missing ' + event)), 5000)
    stream.addEventListener(event, e => {
      clearTimeout(timer)
      resolve((e as MessageEvent<string>).data)
    }, { once: true })
  }).then(value => JSON.parse(value))
}

test('real HTTP keeps the full list for two rooms, entries, replay, context, search and footprint', async t => {
  const sinks = new Map<string, Parameters<NonNullable<Parameters<typeof createLiveMiddleware>[0]>>[1]>()
  const base = await backendHttp(t, createLiveMiddleware((id, sink) => { sinks.set(id, sink) }))
  const path = base + 'engine/stream?rooms=101,102'
  const before = await fetch(path + '&' + new URLSearchParams({ highlightUids: full }))
  assert.equal(before.status, 431)
  const stream = openUidStream(path, 'local', full)
  t.after(() => stream.close())
  const snapshot = await next(stream, 'snapshot')
  const other = openUidStream(path, 'local', ids.slice(1).join(','))
  t.after(() => other.close())
  await next(other, 'snapshot')
  function message(room: string, uid: string) {
    sinks.get(room)!.event!({ cmd: 'DANMU_MSG', kind: 'comment',
      payload: { cmd: 'DANMU_MSG', info: [[], '跨房测试', [uid, '同名']] } })
  }
  const a = next(stream, 'events')
  const b = next(other, 'events')
  message('101', first)
  const [head] = await a
  assert.equal(head.senderUid, first)
  assert.equal(head.isWatchedUid, true)
  assert.equal((await b)[0].isWatchedUid, undefined)
  const c = next(stream, 'events')
  message('102', tail)
  const [last] = await c
  assert.equal(last.senderUid, tail)
  assert.equal(last.isWatchedUid, true)
  stream.close()
  other.close()
  const again = openUidStream(path + '&afterSeq=' + head.seq + '&engineId=' + snapshot.engineId, 'local', full)
  t.after(() => again.close())
  const replay = await next(again, 'replay')
  assert.equal(replay.events[0].senderUid, tail)
  assert.equal(replay.events[0].isWatchedUid, true)
  async function read(suffix: string, list = full) {
    const { url, init } = uidRequest(base + 'engine/' + suffix, 'local', list)
    assert.ok(url.length < 256)
    const response = await fetch(url, init)
    assert.equal(response.status, 200)
    return response.json()
  }
  const watched = (items: DDEvent[]) => items.filter(e => e.isWatchedUid).map(e => e.senderUid).sort()
  assert.deepEqual(watched((await read('search?rooms=101,102')).items), [first, tail])
  assert.deepEqual(watched((await read('search', '')).items), [])
  assert.deepEqual(watched((await read('search', first)).items), [first])
  assert.deepEqual(watched((await read('context?roomId=102&seq=' + last.seq)).items), [tail])
  for (const id of [first, tail]) assert.deepEqual(watched((await read('uid/' + id)).footprint.recentEvents), [id])
  const entries = openUidStream(base + 'entries?rooms=103', 'local', full + ',42', true)
  t.after(() => entries.close())
  await new Promise<void>((resolve, reject) => {
    entries.onopen = () => resolve()
    entries.onerror = () => reject(Error('entries unavailable'))
  })
  for (const uid of [first, tail, '42']) {
    const arriving = next(entries, 'room-entry')
    for (const id of ['444', uid]) sinks.get('103')!.event!({
      cmd: 'INTERACT_WORD', kind: 'interaction', payload: { data: { uid: id, msg_type: 1, uname: '测试观众' } },
    })
    assert.equal((await arriving).uid, uid)
  }
  const restarted = await backendHttp(t, createLiveMiddleware(() => {}))
  const fresh = openUidStream(restarted + 'engine/stream?rooms=101&afterSeq=1&engineId=' + snapshot.engineId, 'local', full)
  t.after(() => fresh.close())
  assert.notEqual((await next(fresh, 'snapshot')).engineId, snapshot.engineId)
})

test('UID bodies reject mixed, partial, oversized and stale account lists', async t => {
  const base = await backendHttp(t, createLiveMiddleware(() => {}, {
    requireLogin: true, verifySession: async () => ({ status: 200, user: { id: 'alpha', name: '甲' } }),
  }))
  for (const path of ['entries?rooms=101', 'engine/stream?rooms=101', 'engine/search', 'engine/context?roomId=101', 'engine/uid/77']) {
    for (const [owner, status] of [['account:beta', 409], ['local', 409]] as const) {
      const { url, init } = uidRequest(base + path, owner, full, path.startsWith('entries'))
      assert.equal((await fetch(url, init)).status, status)
    }
  }
  const { url, init } = uidRequest(base + 'engine/search', 'account:alpha', full)
  assert.equal((await fetch(url, init)).status, 200)
  assert.equal((await fetch(url + '?highlightUids=22', init)).status, 400)
  for (const uids of [full + ',42', '11,NaN', '11,', 42, '0', ['12']]) {
    assert.equal((await fetch(url, { ...init, body: JSON.stringify({ uids }) })).status, 400)
  }
  assert.equal((await fetch(base + 'entries?rooms=101&uids=5&account=beta')).status, 409)
})
