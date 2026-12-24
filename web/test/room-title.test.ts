import assert from 'node:assert/strict'
import test from 'node:test'
import { createDDEventEngine } from '../server/dd-event-engine.ts'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { backendHttp } from './backend-http.ts'
import { DDEventClientStore } from '../src/dd-event-client-store.ts'
import { matchesStudioSearch, classifyStudioCardModel } from '../src/studio-inspector-model.ts'

const id = '1741667419'
const uid = '1149064559'
const original = '16家今天中午的饭'
const updated = '1616我们喜浣你'

test('title changes distinguish baseline, duplicates, area changes and renaming back', () => {
  const engine = createDDEventEngine()
  engine.seedRoomTitle(id, original)
  const push = (title: string, area_name?: string) => engine.ingestCommand(id, { cmd: 'ROOM_CHANGE', data: { title, area_name } })
  assert.deepEqual(push(original), [])
  assert.deepEqual(push('  '), [])
  const [event] = push(updated, '王者荣耀')
  assert.deepEqual(event.titleChange, { previous: original, title: updated, source: 'push' })
  assert.equal(classifyStudioCardModel(event), 'S')
  assert.ok(matchesStudioSearch(event, '1616'))
  assert.ok(!matchesStudioSearch(event, 'uid:1616'))
  for (const term of [updated, original, '改标题', '标题更新']) {
    assert.ok(matchesStudioSearch(event, term))
    assert.equal(engine.search({ q: term }).totalMatched, 1)
  }
  assert.deepEqual(push(' ' + updated, '王者荣耀'), [])
  assert.deepEqual(engine.updateRoomTitle(id, updated, 'poll'), [])
  assert.equal(push(updated, '聊天')[0].titleChange, undefined)
  assert.equal(engine.getRoomStats(id).titleChangeCount, 1)
  assert.equal(push(original)[0].titleChange?.previous, updated)
  assert.equal(engine.getRoomStats(id).titleChangeCount, 2)
  assert.equal(engine.getRoomStats('9001').title, undefined)
})

test('recent titles survive the snapshot cutoff, with bounded room-local history', () => {
  const engine = createDDEventEngine()
  engine.seedRoomTitle(id, original)
  for (let i = 1; i <= 22; i++) engine.updateRoomTitle(id, '标题' + i, 'push')
  for (let i = 1; i <= 300; i++) engine.ingestCommand(id, { cmd: 'NOTICE_MSG', msg_common: '消息' + i })
  const snapshot = engine.getInitialSnapshot([id], new Set())
  assert.ok(!snapshot.recentByRoom[id].some(ev => ev.titleChange))
  const stats = snapshot.roomStats[id]
  assert.equal(stats.titleChangeCount, 22)
  assert.equal(stats.recentTitleChanges?.length, 20)
  assert.equal(stats.recentTitleChanges?.[0].titleChange?.title, '标题22')
  assert.equal(stats.recentTitleChanges?.at(-1)?.titleChange?.title, '标题3')
})

test('a live engine stream delivers a push and reconciles a missed change without reloading playback', async t => {
  let sink: Parameters<NonNullable<Parameters<typeof createLiveMiddleware>[0]>>[1] | undefined
  let channels = 0, reads = 0
  let release!: (value: unknown) => void
  const pending = new Promise(resolve => { release = resolve })
  const rows = (title: string) => ({ [uid]: { room_id: Number(id), live_status: 1, title } })
  const base = await backendHttp(t, createLiveMiddleware((_room, current) => { sink = current }, {
    readChannel: async room => {
      channels++
      return { ...room, title: original, ownerUid: uid, live: true }
    },
    titleIntervalMs: 25,
    readApi: async url => {
      assert.deepEqual(new URL(url).searchParams.getAll('uids[]'), [uid])
      reads++
      if (reads === 1) return pending
      if (reads === 2) throw Error('temporary status error')
      if (reads === 3) return { [uid]: { room_id: 123, live_status: 1, title: '其他房间' } }
      return rows('下一局')
    },
  }))
  const stop = new AbortController()
  t.after(() => stop.abort())
  await (await fetch(base + 'channels?rooms=' + id)).json()
  const response = await fetch(base + 'engine/stream?rooms=' + id, {
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]),
  })
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  async function next(type: string) {
    while (true) {
      const split = buffer.indexOf('\n\n')
      if (split < 0) {
        const { done, value } = await reader.read()
        assert.ok(!done)
        buffer += value
        continue
      }
      const line = buffer.slice(0, split)
      buffer = buffer.slice(split + 2)
      const prefix = `event: ${type}\ndata: `
      if (line.startsWith(prefix)) return JSON.parse(line.slice(prefix.length))
    }
  }
  const client = new DDEventClientStore()
  client.applySnapshot(await next('snapshot'))
  assert.equal(client.getSnapshot().roomStatsByRoom[id].title, original)
  assert.equal(client.getSnapshot().roomStatsByRoom[id].titleChangeCount, 0)
  for (let i = 0; i < 200 && !reads; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(reads, 1)
  assert.ok(sink?.event)
  sink.event({ cmd: 'ROOM_CHANGE', kind: 'room', payload: { cmd: 'ROOM_CHANGE', data: { title: updated } } })
  release(rows(original))
  client.applyReplay(await next('replay'))
  assert.equal(client.getSnapshot().roomStatsByRoom[id].title, updated)
  client.applyReplay(await next('replay'))
  const state = client.getSnapshot()
  assert.equal(state.roomStatsByRoom[id].title, '下一局')
  assert.equal(state.roomStatsByRoom[id].titleChangeCount, 2)
  assert.deepEqual(state.eventsByRoom[id].map(e => e.titleChange?.source), ['poll', 'push'])
  assert.equal(channels, 1)
  const result = await (await fetch(base + 'engine/search?rooms=' + id + '&q=改标题')).json()
  assert.equal(result.totalMatched, 2)
  stop.abort()
})

test('new admission picks up the current title without recording an off-wall change', async t => {
  let title = original
  const base = await backendHttp(t, createLiveMiddleware(() => {}, {
    readChannel: async room => ({ ...room, title, live: true }),
  }))
  const channels = async (rooms = id) => (await fetch(base + 'channels?rooms=' + rooms)).json()
  const stats = async () => (await fetch(base + 'engine/room-stats?roomId=' + id)).json()
  async function join() {
    const response = await fetch(base + 'engine/stream?rooms=' + id, { signal: AbortSignal.timeout(5000) })
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    let body = ''
    while (!body.includes('event: snapshot\n') || !body.endsWith('\n\n')) {
      const part = await reader.read()
      assert.ok(!part.done)
      body += part.value
    }
    const snapshot = JSON.parse(body.split('event: snapshot\ndata: ')[1].split('\n')[0])
    return { reader, stats: snapshot.roomStats[id] }
  }
  await channels()
  const first = await join()
  assert.equal(first.stats.title, original)
  title = updated
  await channels()
  await channels(Array.from({ length: 32 }, (_, i) => String(1000 + i)).join(','))
  assert.equal((await stats()).title, original)
  await first.reader.cancel()
  // The HTTP close callback can run after the client's cancellation resolves.
  for (let i = 0; i < 20; i++) {
    await channels()
    if ((await stats()).title === updated) break
  }
  const second = await join()
  assert.equal(second.stats.title, updated)
  assert.equal(second.stats.titleChangeCount, 0)
  await second.reader.cancel()
})
