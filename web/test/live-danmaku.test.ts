import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { setImmediate as flushRequests } from 'node:timers/promises'
import { brotliCompressSync } from 'node:zlib'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodePackets, decodeRoomFrame, frame, subscribeRoom } from '../server/bilibili.ts'
import { createRoomSubscriptions } from '../server/room-subscriptions.ts'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { readActiveSuperChats, readComment, readSuperChat } from '../server/bilibili-events.ts'
import { parseBiliJson } from '../server/bilibili-json.ts'
import { readGifts } from '../server/live-gifts.ts'
import { readRoomEntry } from '../server/room-entry.ts'
import { readSetup, saveSetup, session, writeAccountJson } from '../server/dd-account.ts'
import { commentParts, normalizeBiliUid, parseLiveGift, parseRoomId, parseRoomIds } from '../src/live-danmaku.ts'
import { defaultSetup, maxHighlightUids, mergeMessages, parseSetup, roomLabels, setupForRoom } from '../src/danmaku-setup.ts'
import { hasDuplicateRoomName } from '../src/danmaku-wheel.ts'
import { resolveWheelLinesFromLibrary } from '../src/support-library.ts'
import { backendHttp } from './backend-http.ts'

test('cross-pane preference is independent of the master switch and preserves legacy visibility', () => {
  assert.equal(parseSetup({}).crossPane, true)
  assert.equal(parseSetup({ crossPane: 'false' }).crossPane, true)
  const legacy = parseSetup({ overlay: false })
  assert.equal(legacy.overlay, false)
  assert.equal(legacy.crossPane, true)
  for (const overlay of [true, false]) {
    const saved = parseSetup(JSON.parse(JSON.stringify({ ...defaultSetup, overlay, crossPane: false })))
    assert.equal(saved.overlay, overlay)
    assert.equal(saved.crossPane, false)
  }
})

test('saved collaboration groups are disjoint and retain rooms absent from the current wall', () => {
  const setup = parseSetup({
    rooms: ['101'],
    collaborationGroups: [['101', '101', '102', 'invalid'], ['102', '103'], ['103', '104'], ['105']],
  })
  assert.deepEqual(setup.collaborationGroups, [['101', '102'], ['103', '104']])
  assert.deepEqual(parseSetup(JSON.parse(JSON.stringify(setup))).collaborationGroups, setup.collaborationGroups)
  assert.deepEqual(parseSetup({ rooms: ['101'] }).collaborationGroups, [])
})

test('room input accepts links and IDs and limits distinct subscriptions', () => {
  assert.equal(parseRoomId(' https://live.bilibili.com/1727076670?live_from=85002&spm_id_from=333.1365.list.card_live.click '), '1727076670')
  assert.equal(parseRoomId('live.bilibili.com/1727076670/#watch'), '1727076670')
  assert.equal(parseRoomId('【枝堇-哔哩哔哩直播】 https://live.bilibili.com/blanc/1727076670?spm_id_from=333.999'), '1727076670')
  assert.equal(parseRoomId('https://live.bilibili.com/h5/1727076670?from=share'), '1727076670')
  assert.equal(parseRoomId('https://live.bilibili.com.example/123'), null)
  assert.equal(parseRoomId('https://other.example@live.bilibili.com/123'), null)
  assert.deepEqual(parseRoomIds('123，https://live.bilibili.com/456?from=web\n123'), ['123', '456'])
  assert.equal(parseRoomIds('https://bilibili.com.example/123'), null)
  assert.equal(parseRoomIds(Array.from({ length: 17 }, (_, i) => i + 1).join(',')), null)
})

test('decoded packets preserve join, heartbeat, and nested messages', () => {
  const data = Buffer.concat([frame(8, '{"code":0}'), frame(3, ''), frame(5, '{"cmd":"DANMU_MSG","info":[[],"hello"]}')])
  const packed = frame(5, brotliCompressSync(data), 3)
  const packets = decodePackets(packed)
  assert.deepEqual(packets.map(packet => packet.op), [8, 3, 5])
  assert.equal(readComment(JSON.parse(packets[2].payload.toString()), '101')?.text, 'hello')
  assert.throws(() => decodePackets(packed.subarray(0, 14)))
})

test('shares a room connection until its last viewer leaves and delivers live state to new viewers', () => {
  const upstream: { roomId: string; sink: Parameters<typeof subscribeRoom>[1]; signal: AbortSignal }[] = []
  const subscribe = createRoomSubscriptions((roomId, sink, signal) => { upstream.push({ roomId, sink, signal }) })
  function viewer() {
    const lifetime = new AbortController()
    const events: string[] = []
    subscribe('101', {
      state: state => events.push(state.phase),
      message: comment => events.push(comment.text),
      superChat: chat => events.push(chat.text),
    }, lifetime.signal)
    return { lifetime, events }
  }

  const first = viewer()
  upstream[0].sink.state({ roomId: '101', phase: 'joined' })
  const chat = { upstreamId: '11', amount: 30, text: '在展醒目留言', sender: undefined, medal: undefined, expiresAt: Date.now() + 60_000 }
  upstream[0].sink.superChat(chat)
  const second = viewer()
  upstream[0].sink.superChat(chat)
  assert.deepEqual(upstream.map(entry => entry.roomId), ['101'])
  upstream[0].sink.message({ text: '现有两位观众' })
  first.lifetime.abort()
  assert.equal(upstream[0].signal.aborted, false)
  upstream[0].sink.message({ text: '只剩一位观众' })
  assert.deepEqual(first.events, ['joined', '在展醒目留言', '现有两位观众'])
  assert.deepEqual(second.events, ['joined', '在展醒目留言', '现有两位观众', '只剩一位观众'])
  second.lifetime.abort()
  assert.equal(upstream[0].signal.aborted, true)

  const next = viewer()
  assert.equal(upstream.length, 2)
  assert.deepEqual(next.events, [])
  next.lifetime.abort()
})

test('refreshes rejected guest credentials and resumes danmaku for all viewers after backoff', async t => {
  const roomId = '1741667419'
  const attempts: { url: URL; headers: Headers }[] = []
  const failures = [
    { response: Response.json({ code: -412 }, { status: 412 }), reason: 'B 站返回 -412' },
    { response: Response.json({ code: '-352' }, { status: 403 }), reason: 'B 站返回 -352' },
    ...[-352, -412, -500, -504, -509, 429].map(code => ({ response: Response.json({ code }), reason: `B 站返回 ${code}` })),
    ...[429, 503].map(status => ({ response: new Response(null, { status }), reason: `B 站 HTTP ${status}` })),
  ]
  let missingHttpReads = 0
  let navReads = 0
  let deviceReads = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/nav')) {
      const image = `https://i0.hdslb.com/${String(++navReads).repeat(32)}.png`
      return Response.json({ code: -101, data: { wbi_img: { img_url: image, sub_url: image } } })
    }
    if (url.pathname.endsWith('/spi')) {
      const id = ++deviceReads
      return Response.json({ code: 0, data: { b_3: `device-${id}`, b_4: `extra+/${id}=` } })
    }
    if (url.pathname.endsWith('/getMessageList')) return Response.json({ code: 0, data: { list: [] } })
    assert(url.pathname.endsWith('/getDanmuInfo'))
    if (url.searchParams.get('id') === '405') {
      missingHttpReads++
      return new Response('Not Found', { status: 404 })
    }
    if (url.searchParams.get('id') !== roomId) return Response.json({ code: -404 })
    attempts.push({ url, headers: new Headers(init.headers) })
    return failures[attempts.length - 1]?.response ?? Response.json({ code: 0, data: {
      host_list: [{ host: 'test.chat.bilibili.com', wss_port: 443 }], token: 'test-token',
    } })
  })

  const sockets: MockSocket[] = []
  class MockSocket extends EventTarget {
    sent: Buffer[] = []
    closed = false
    constructor() { super(); sockets.push(this) }
    send(packet: Buffer) { this.sent.push(packet) }
    close() { this.closed = true }
    receive(packet: Buffer) {
      this.dispatchEvent(new MessageEvent('message', { data: Uint8Array.from(packet).buffer }))
    }
  }
  t.mock.method(globalThis, 'WebSocket', function () { return new MockSocket() })

  const subscribe = createRoomSubscriptions()
  function viewer(id = roomId) {
    const lifetime = new AbortController()
    const events: string[] = []
    const audiences: [number | null, string?][] = []
    t.after(() => lifetime.abort())
    subscribe(id, {
      audience: (count, cap) => audiences.push([count, cap]),
      state: state => events.push(state.reason ? `${state.phase}: ${state.reason}` : state.phase),
      message: comment => events.push(comment.text),
      superChat: () => {},
    }, lifetime.signal)
    return { lifetime, events, audiences }
  }

  const first = viewer()
  await flushRequests()
  const second = viewer()
  assert.deepEqual(first.events, ['connecting', 'retrying: B 站返回 -412'])
  assert.deepEqual(second.events, ['retrying: B 站返回 -412'])

  for (const [index, failure] of failures.entries()) {
    const delay = Math.min(2000 * 2 ** index, 60_000)
    assert.equal(first.events.at(-1), `retrying: ${failure.reason}`)
    t.mock.timers.tick(delay - 1)
    await flushRequests()
    assert.equal(attempts.length, index + 1)
    t.mock.timers.tick(1)
    await flushRequests()
    assert.equal(attempts.length, index + 2)
  }
  assert.deepEqual(second.events, first.events.slice(1))
  assert.deepEqual([navReads, deviceReads], [5, 5])
  for (const [index, { url, headers }] of attempts.entries()) {
    const id = Math.min(index + 1, 5)
    assert.equal(headers.get('origin'), 'https://live.bilibili.com')
    assert.equal(headers.get('referer'), 'https://live.bilibili.com/')
    assert.match(headers.get('user-agent') ?? '', /Mozilla\/5\.0 \(.+\) .*Chrome\//)
    assert.equal(headers.get('cookie'), `buvid3=device-${id}; buvid4=extra+/${id}=`)
    const query = `id=${roomId}&type=0&wts=${url.searchParams.get('wts')}`
    assert.equal(url.searchParams.get('w_rid'), createHash('md5').update(query + String(id).repeat(32)).digest('hex'))
  }

  assert.equal(sockets.length, 1)
  const [socket] = sockets
  socket.dispatchEvent(new Event('open'))
  const [auth] = decodePackets(socket.sent[0])
  assert.equal(JSON.parse(auth.payload.toString()).buvid, 'device-5')
  socket.receive(frame(8, '{"code":0}'))
  socket.receive(frame(5, '{"cmd":"DANMU_MSG","info":[[],"恢复弹幕"]}'))
  for (const entry of [first, second]) assert.deepEqual(entry.events.slice(-2), ['joined', '恢复弹幕'])

  socket.receive(frame(5, '{"cmd":"WATCHED_CHANGE","data":{"num":9001}}'))
  socket.receive(frame(5, '{"cmd":"ONLINE_RANK_COUNT","data":{"count":42}}'))
  socket.receive(frame(5, '{"cmd":"ONLINE_RANK_COUNT","data":{"online_count":-1}}'))
  assert.deepEqual(first.audiences, [])
  socket.receive(frame(5, '{"cmd":"ONLINE_RANK_COUNT","data":{"count":42,"online_count":0}}'))
  socket.receive(frame(5, '{"cmd":"ONLINE_RANK_COUNT","data":{"online_count":0}}'))
  const late = viewer()
  assert.deepEqual(late.audiences, [[0, undefined]])
  late.lifetime.abort()
  socket.receive(frame(5, '{"cmd":"ONLINE_RANK_COUNT","data":{"online_count":1234,"online_count_text":"1234+"}}'))
  socket.receive(frame(5, '{"cmd":"PREPARING"}'))
  for (const entry of [first, second]) assert.deepEqual(entry.audiences, [[0, undefined], [1234, '1234+'], [null, undefined]])
  const afterEnd = viewer()
  assert.deepEqual(afterEnd.audiences, [])
  afterEnd.lifetime.abort()

  first.lifetime.abort()
  assert.equal(socket.closed, false)
  second.lifetime.abort()
  assert.equal(socket.closed, true)

  const missing = viewer('404')
  const missingHttp = viewer('405')
  await flushRequests()
  t.mock.timers.tick(120_000)
  await flushRequests()
  assert.deepEqual(missing.events, ['connecting', 'unavailable: B 站返回 -404'])
  assert.deepEqual(missingHttp.events, ['connecting', 'unavailable: B 站 HTTP 404'])
  assert.equal(missingHttpReads, 1)
})

test('normalizes Japanese and suffixed Super Chat commands and filters expired snapshots', () => {
  const data = { id: '44', message_jpn: '表示テスト', price: '50', start_time: 1_700_000_000,
    end_time: '1700000060', time: '60', background_price_color: '#ABC123',
    user_info: { face: '//i0.hdslb.com/bfs/face/avatar.jpg', uname: '发送者' } }
  const chat = readSuperChat({ cmd: 'SUPER_CHAT_MESSAGE_JPN:1', data })!
  assert.equal(chat.amount, 50)
  assert.equal(chat.text, '表示テスト')
  assert.equal(chat.avatar, 'https://i0.hdslb.com/bfs/face/avatar.jpg')
  assert.equal(chat.durationSec, 60)
  assert.equal(chat.expiresAt, 1_700_000_060_000)
  assert.equal(chat.color, '#ABC123')
  assert.deepEqual(readActiveSuperChats({ list: [data] }, 1_700_000_030_000), [chat])
  assert.deepEqual(readActiveSuperChats({ list: [data] }, 1_700_000_080_000), [])
  assert.deepEqual(readActiveSuperChats({ list: null }), [])
})

test('an initial SC keeps its original interval as the snapshot remaining time decreases', () => {
  const start = 1_700_000_000, duration = 3600
  const data = { id: 7, message: '样本', price: 1000, start_time: start, end_time: start + duration }
  for (const elapsed of [2528, 2560]) {
    const at = start + elapsed
    const wire = { ...data, time: duration - elapsed, ts: at }
    const [chat] = readActiveSuperChats({ list: [wire] }, at * 1000)
    assert.equal(chat.occurredAt, start * 1000)
    assert.equal(chat.expiresAt, (start + duration) * 1000)
    assert.equal(chat.durationSec, duration)
    assert.equal(readSuperChat({ cmd: 'SUPER_CHAT_MESSAGE', data: wire })?.durationSec, duration)
    const [relative] = readActiveSuperChats({ list: [{ ...wire, end_time: null }] }, at * 1000)
    assert.deepEqual(relative, chat)
  }
  const at = (start + duration) * 1000
  assert.deepEqual(readActiveSuperChats({ list: [data] }, at), [])
  assert.equal(readActiveSuperChats({ list: [data] }, at, id => id === '7')[0].expiresAt, at)
  assert.deepEqual(readActiveSuperChats({ list: [{ ...data, end_time: null, ts: start + duration, time: '0' }] }, at), [])
  const [deadline] = readActiveSuperChats({ list: [{ ...data, start_time: null, time: 90, ts: start + 3510 }] }, at - 90_000)
  assert.equal(deadline.durationUnknown, true)
  assert.equal(deadline.occurredAt, undefined)
  assert.equal(deadline.expiresAt, at)
  const [noClock] = readActiveSuperChats({ list: [{ ...data, end_time: null, time: 90 }] }, at - 90_000)
  assert.equal(noClock.timingUnavailable, true)
  assert.equal(noClock.expiresAt, undefined)
})

test('SC snapshots correct a partial live record without restarting or replacing its first language', () => {
  let source!: Parameters<typeof subscribeRoom>[1]
  const subscribe = createRoomSubscriptions((_id, sink) => { source = sink })
  const life = new AbortController(), later = new AbortController()
  type Chat = Parameters<typeof source.superChat>[0]
  const rows: Chat[] = [], replay: Chat[] = []
  const sink = (out: Chat[]) => ({ state() {}, message() {}, superChat(chat: Chat) { out.push(chat) } })
  subscribe('101', sink(rows), life.signal)
  const now = Math.floor(Date.now() / 1000), start = now - 2528, end = start + 3600
  const bare = { id: 17, price: 1000, message: '原文' }
  const missing = readSuperChat({ cmd: 'SUPER_CHAT_MESSAGE', data: bare })!
  const [snapshot] = readActiveSuperChats({ list: [{ ...bare, message: '翻译', start_time: start, end_time: end, ts: now, time: end - now }] })
  source.superChat(missing)
  source.superChat(snapshot, 'snapshot')
  source.superChat(snapshot, 'snapshot')
  source.superChat(missing)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].timingUnavailable, true)
  assert.equal(rows[1].text, '原文')
  assert.equal(rows[1].durationSec, 3600)
  assert.equal(rows[1].expiresAt, end * 1000)
  subscribe('101', sink(replay), later.signal)
  assert.deepEqual(replay, [rows[1]])
  const expired = { ...snapshot, occurredAt: (now - 3601) * 1000, expiresAt: (now - 1) * 1000 }
  source.superChat(expired, 'snapshot')
  assert.equal(rows.at(-1)?.expiresAt, (now - 1) * 1000)
  const final = new AbortController(), after: Chat[] = []
  subscribe('101', sink(after), final.signal)
  assert.equal(after.length, 0)
  final.abort(); later.abort(); life.abort()
})

test('a snapshot can expire an existing SC even when it only knows the deadline', () => {
  const now = Math.floor(Date.now() / 1000)
  for (const start of [undefined, now - 100]) {
    let upstream!: Parameters<typeof subscribeRoom>[1]
    const subscribe = createRoomSubscriptions((_room, sink) => { upstream = sink })
    const life = new AbortController(), late = new AbortController()
    const ends: (number | undefined)[] = []
    const viewer = { state() {}, message() {}, superChat: (chat: Parameters<typeof upstream.superChat>[0]) => ends.push(chat.expiresAt) }
    subscribe('101', viewer, life.signal)
    const bare = { id: 7, price: 100, message: '样本' }
    const first = readSuperChat({ cmd: 'SUPER_CHAT_MESSAGE', data: { ...bare, start_time: start, end_time: now + 200 } })!
    upstream.superChat(first, start ? undefined : 'snapshot')
    const [ended] = readActiveSuperChats({ list: [{ ...bare, end_time: now - 1 }] }, now * 1000, upstream.hasSuperChat)
    upstream.superChat(ended, 'snapshot')
    const stale = readSuperChat({ cmd: 'SUPER_CHAT_MESSAGE', data: { ...bare, end_time: now + 120 } })!
    upstream.superChat(stale, 'snapshot')
    subscribe('101', { ...viewer }, late.signal)
    assert.deepEqual(ends, [(now + 200) * 1000, (now - 1) * 1000])
    const [corrected] = readActiveSuperChats({ list: [{ ...bare, start_time: now - 10, end_time: now + 20 }] })
    upstream.superChat(corrected, 'snapshot')
    assert.deepEqual(ends.slice(2), [(now + 20) * 1000, (now + 20) * 1000])
    late.abort(); life.abort()
  }
})

test('viewer feed carries room-scoped audience updates and the end-of-stream clear', async t => {
  const routes = await backendHttp(t, createLiveMiddleware((_roomId, sink) => {
    sink.audience?.(0)
    sink.audience?.(null)
  }))
  const response = await fetch(routes + 'feed?rooms=101&batch=1', { signal: AbortSignal.timeout(3000) })
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let frames = ''
  try {
    while (!frames.includes('"count":null')) {
      const chunk = await reader.read()
      assert(!chunk.done, 'Viewer feed closed before the audience updates')
      frames += chunk.value
    }
    const audiences = frames.matchAll(/^event: audience\ndata: (.+)$/gm)
    assert.deepEqual([...audiences].map(match => JSON.parse(match[1])), [
      { roomId: '101', count: 0 },
      { roomId: '101', count: null },
    ])
  } finally {
    await reader.cancel()
  }
})

test('serves ten 16-room workbenches and a 32-room viewer through the same SSE service', { timeout: 15_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const starts: string[] = []
  const active = new Set<string>()
  let resolveClosed: () => void
  const allRoomsClosed = new Promise<void>(resolve => { resolveClosed = resolve })
  const routes = await backendHttp(t, createLiveMiddleware((roomId, sink, signal) => {
    starts.push(roomId)
    active.add(roomId)
    signal.addEventListener('abort', () => {
      active.delete(roomId)
      if (!active.size) resolveClosed()
    }, { once: true })
    sink.state({ roomId, phase: 'joined' })
  }))
  const lifetime = new AbortController()
  t.after(() => lifetime.abort())
  const base = routes + 'feed'
  const rooms = Array.from({ length: 33 }, (_, index) => String(index + 1))

  async function readJoins(response: Response, expected: string[]) {
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    const joined = new Set<string>()
    let buffer = ''
    try {
      while (joined.size < expected.length) {
        const chunk = await reader.read()
        assert(!chunk.done, 'SSE closed before all rooms joined')
        buffer += chunk.value
        const frames = buffer.split('\n\n')
        buffer = frames.pop()!
        for (const frame of frames) {
          if (frame.startsWith('event: room\ndata: ')) joined.add(JSON.parse(frame.slice('event: room\ndata: '.length)).roomId)
        }
      }
      assert.deepEqual([...joined].sort(), [...expected].sort())
    } finally {
      reader.releaseLock()
    }
  }

  const responses = await Promise.all([...Array.from({ length: 10 }, () => 16), 32].map(async count => {
    const expected = rooms.slice(0, count)
    const response = await fetch(`${base}?rooms=${expected.join(',')}`, { signal: lifetime.signal })
    assert.equal(response.status, 200)
    return { response, expected }
  }))
  // Headers confirm each real HTTP stream has scheduled its room subscriptions.
  t.mock.timers.tick(0)
  assert.deepEqual(starts, rooms.slice(0, 1))
  t.mock.timers.tick(179)
  assert.deepEqual(starts, rooms.slice(0, 1))
  t.mock.timers.tick(1)
  assert.deepEqual(starts, rooms.slice(0, 2))
  t.mock.timers.tick(30 * 180 - 1)
  assert.deepEqual(starts, rooms.slice(0, 31))
  t.mock.timers.tick(1)
  assert.deepEqual(starts, rooms.slice(0, 32))
  await Promise.all(responses.map(({ response, expected }) => readJoins(response, expected)))
  assert.equal(starts.length, 32)
  assert.equal(active.size, 32)
  assert.equal((await fetch(`${base}?rooms=${rooms.join(',')}`)).status, 400)
  lifetime.abort()
  await allRoomsClosed
  assert.equal(active.size, 0)
})

test('normalization excludes unrelated commands and mirrored chatter', () => {
  assert.equal(readComment({ cmd: 'INTERACT_WORD', info: [[], 'hello'] }, '101'), undefined)
  const meta = Array(16).fill(null)
  meta[15] = { extra: '{"is_mirror":true}' }
  assert.equal(readComment({ cmd: 'DANMU_MSG', info: [meta, 'mirror'] }, '101'), undefined)
  const comment = readComment({ cmd: 'DANMU_MSG:6:0:2:2:2:0', info: [[], '  real  ', [1000, '  Viewer  ']] }, '101')
  assert.deepEqual([comment?.text, comment?.sender], ['real', 'Viewer'])
})

test('normal danmaku keeps its body RGB and current-room guard independently', () => {
  function comment(color: unknown, extraColor: unknown, guard: unknown) {
    const meta = [0, 1, 25, color]
    meta[15] = { extra: JSON.stringify({ color: extraColor }), user: { medal: { guard_level: 1 } } }
    return readComment({ cmd: 'DANMU_MSG', info: [meta, '正文', [1000, '昵称', 0, 0, 0, 0, 0, '#123456'], [], [], [], 0, guard] }, '101')!
  }
  assert.equal(comment(0, 0x123456, 3).textColor, 0)
  assert.equal(comment(0, 0x123456, 3).guardLevel, 3)
  assert.equal(comment(0xffffff, 0x123456, 2).textColor, 0xffffff)
  assert.equal(comment(undefined, 0x123456, 2).textColor, 0x123456)
  assert.equal(comment(undefined, 0x123456, 2).guardLevel, 2)
  assert.equal(comment(0x1000000, 3.1, 1).textColor, undefined)
  assert.equal(comment(0x1000000, 3.1, 1).guardLevel, 1)
  assert.equal(comment(-1, '1193046', 0).textColor, undefined)
  assert.equal(comment(-1, undefined, 0).guardLevel, undefined)
  assert.equal(comment(undefined, undefined, '3').guardLevel, undefined)
})

test('keeps a valid upstream danmaku ID as optional messageId', () => {
  const meta: unknown[] = []
  const read = (extra: unknown) => {
    meta[15] = { extra }
    return readComment({ cmd: 'DANMU_MSG:6:0:2:2:2:0', info: [meta, '弹幕', [1000, '观众']] }, '101')!
  }
  for (const id of ['a7e4d5c60f9852ecc3736bb1b65a9de520', 'A'.repeat(32), 'A14b11d8-1b61-42ca-b280-6a78dcac8ab2',
    '9223372036854775807', 42]) {
    assert.deepEqual(read(JSON.stringify({ id_str: id, send_from_me: false })), {
      text: '弹幕', sender: '观众', senderUid: '1000', medal: undefined, emotes: undefined, messageId: String(id),
    })
  }
  for (const extra of [undefined, '{', '{}', JSON.stringify({ id_str: '<img onerror=alert(1)>' }),
    JSON.stringify({ id_str: 'A'.repeat(65) }), JSON.stringify({ id_str: '1234\n' }),
    JSON.stringify({ id_str: Number.MAX_SAFE_INTEGER + 1 })]) {
    const comment = read(extra)
    assert.equal(comment.text, '弹幕')
    assert.equal(Object.hasOwn(comment, 'messageId'), false)
  }
})

test('normalizes current Bilibili emotes, medals and paid messages', () => {
  const meta: unknown[] = []
  meta[15] = { extra: JSON.stringify({ emots: {
    '[枝叶]': { emoticon_unique: 'room_101_2', url: 'http://i0.hdslb.com/bfs/live/leaf.png' },
    '[外房]': { emoticon_unique: 'room_102_2', url: 'https://i0.hdslb.com/bfs/live/foreign.png' },
    '[无效]': { url: 'https://not-hdslb.com/bfs/live/invalid.png' },
  } }) }
  const comment = readComment({ cmd: 'DANMU_MSG', info: [meta, '好[枝叶][外房][无效]', [], [12, '枝叶团']] }, '101')!
  assert.deepEqual(comment.medal, { name: '枝叶团', level: 12 })
  assert.deepEqual(comment.emotes, [{ token: '[枝叶]', url: 'https://i0.hdslb.com/bfs/live/leaf.png' }])
  assert.deepEqual(commentParts(comment, false), [{ token: '好[枝叶][外房][无效]' }])
  assert.deepEqual(commentParts(comment, true).map(part => part.token), ['好', '[枝叶]', '[外房][无效]'])
  const data = { id: 123, message: '祝贺', price: 30, user_info: { uname: '观众' } }
  assert.deepEqual(readSuperChat({ cmd: 'SUPER_CHAT_MESSAGE', data }), {
    upstreamId: '123', text: '祝贺', amount: 30, sender: '观众', medal: undefined, timingUnavailable: true,
  })
  assert.deepEqual(readSuperChat({ cmd: 'SUPER_CHAT_MESSAGE_JPN', data }), readSuperChat({ cmd: 'SUPER_CHAT_MESSAGE', data }))
})

test('a custom color does not reshuffle unrelated auto-joined rooms', () => {
  const rooms = ['101', '102', '103'].map(id => ({ id, name: id, title: '' }))
  const before = roomLabels(rooms, {})
  const after = roomLabels(rooms, { '102': { color: '#3478ae', font: 'rounded' } })
  assert.deepEqual(after.get('101'), before.get('101'))
  assert.deepEqual(after.get('103'), before.get('103'))
  assert.equal(after.get('102')?.color, '#3478ae')
})

test('validates display settings and assigns non-conflicting default colors', () => {
  const setup = parseSetup({ rooms: ['101', '102', '101', '0'], size: 54, speed: 10, skip: 'all',
    styles: { '102': { color: '#c4acff', font: 'mono' }, '101': { color: '#ffffff', font: 'other' } } })
  const rooms = setup.rooms.map(id => ({ id, name: id, title: '' }))
  const labels = roomLabels(rooms, setup.styles)
  assert.deepEqual(setup.rooms, ['101', '102'])
  assert.equal(setup.showSender, false)
  assert.equal(parseSetup({ showSender: true }).showSender, true)
  assert.deepEqual([setup.size, setup.speed, setup.skip], [34, 45, 20])
  assert.notEqual(labels.get('101')?.color, labels.get('102')?.color)
  assert.equal(labels.get('102')?.font, 'mono')
})

test('every watch font size round-trips globally and per room, including small sizes and old large presets', () => {
  assert.equal(parseSetup({}).size, 18)
  assert.equal(parseSetup({ size: 0 }).size, 1)
  for (let size = 1; size <= 34; size++) {
    const setup = parseSetup({ size, roomOverrides: { '101': { size: 35 - size } } })
    assert.equal(setupForRoom(setup, '102').size, size)
    assert.equal(setupForRoom(setup, '101').size, 35 - size)
  }
})

test('remembers room overrides without pinning inherited settings or losing false and zero', () => {
  const setup = parseSetup({ area: 75, speed: 170, bold: true, roomOverrides: {
    '101': { area: 25, opacity: 0, bold: false, font: 'notoLight' },
    '102': { area: 60, font: 'missing', density: 'overlap' },
  } })
  assert.deepEqual(setup.roomOverrides['102'], { density: 'overlap' })
  const single = setupForRoom(setup, '101')
  assert.deepEqual([single.area, single.opacity, single.bold, single.speed, single.font], [25, 0, false, 170, 'notoLight'])
  assert.equal(setupForRoom(setup, '102').area, 75)
  assert.equal(setupForRoom(setup, undefined).area, 75)
})

test('merges repeated text only inside the same room and keeps sender names', () => {
  const messages = [
    { id: '4', roomId: '101', text: 'hello', sender: 'Alice', occurredAt: 5000 },
    { id: '3', roomId: '102', text: 'hello', sender: 'Bob', occurredAt: 4900 },
    { id: '2', roomId: '101', text: 'hello', sender: 'Charlie', occurredAt: 4800 },
    { id: '1', roomId: '101', text: 'hello', sender: 'Alice', occurredAt: 2000 },
  ]
  assert.deepEqual(mergeMessages(messages, true).map(group => [group.message.id, group.count, group.senders]),
    [['4', 2, ['Alice', 'Charlie']], ['3', 1, ['Bob']], ['1', 1, ['Alice']]])
  assert.equal(mergeMessages(messages, false).length, 4)
})

test('extracts valid senderUid for comments, super chats, and gifts while omitting guest zero', () => {
  assert.equal(normalizeBiliUid(123456), '123456')
  assert.equal(normalizeBiliUid('987654321012345'), '987654321012345')
  assert.equal(normalizeBiliUid(0), undefined)
  assert.equal(normalizeBiliUid('0'), undefined)
  assert.equal(normalizeBiliUid('abc'), undefined)

  const withUid = readComment({ cmd: 'DANMU_MSG', info: [[], '带UID弹幕', [8848123, '有号观众']] }, '101')!
  assert.equal(withUid.sender, '有号观众')
  assert.equal(withUid.senderUid, '8848123')

  const modernMeta: unknown[] = []
  modernMeta[15] = { user: { uid: 775533 } }
  const fromModern = readComment({ cmd: 'DANMU_MSG', info: [modernMeta, '现代UID', [0, '游客脱敏']] }, '101')!
  assert.equal(fromModern.senderUid, '775533')

  const guestZero = readComment({ cmd: 'DANMU_MSG', info: [[], '隐藏UID', [0, '匿***']] }, '101')!
  assert.equal('senderUid' in guestZero, false)

  const sc = readSuperChat({ cmd: 'SUPER_CHAT_MESSAGE', data: { id: 99, uid: 661122, message: 'SC内容', price: 50, user_info: { uname: 'SC观众' } } })!
  assert.equal(sc.senderUid, '661122')

  const gift = parseLiveGift({
    id: 'g1',
    roomId: '101',
    occurredAt: 1000,
    giftName: '小心心',
    quantity: 3,
    sender: '送礼人',
    senderUid: '551122',
    iconUrl: 'http://i0.hdslb.com/bfs/live/heart.png',
  })!
  assert.equal(gift.senderUid, '551122')
  assert.equal(gift.iconUrl, 'https://i0.hdslb.com/bfs/live/heart.png')

  const invalidIconGift = parseLiveGift({
    id: 'g2',
    roomId: '101',
    occurredAt: 1001,
    giftName: '粉丝团灯牌',
    quantity: 1,
    iconUrl: 'https://evil.example/gift.png',
  })!
  assert.equal(invalidIconGift.giftName, '粉丝团灯牌')
  assert.equal(invalidIconGift.quantity, 1)
  assert.equal('iconUrl' in invalidIconGift, false)
})

test('reads modern user.base.name nicknames and preserves >2^53 numeric UIDs from raw upstream JSON frames', () => {
  const largeUid = '354672819012345678'
  const boundaryUid = '9007199254740993'

  // DANMU_MSG where nickname only lives under info[0][15].user.base.name and UID is a bare >2^53 JSON integer
  const rawDanmuJson = `{"cmd":"DANMU_MSG","info":[[0,1,25,16777215,1700000000,0,0,"",0,0,0,"",0,{},"",{"user":{"uid":${largeUid},"base":{"name":"新版基础昵称"}}}],"新版弹幕正文",[${largeUid},""]]}`
  const danmuFrame = frame(5, rawDanmuJson, 0)
  const decodedViewer = decodeRoomFrame(danmuFrame, false)
  const decodedArchive = decodeRoomFrame(danmuFrame, true)
  assert.equal(decodedViewer.length, 1)
  assert.equal(decodedArchive.length, 1)

  const parsedComment = readComment(decodedViewer[0][1], '101')!
  assert.equal(parsedComment.sender, '新版基础昵称')
  assert.equal(parsedComment.senderUid, largeUid)

  // Missing info[2] completely still reads modern user.base.name and user.uid
  const missingLegacyInfo = readComment({
    cmd: 'DANMU_MSG',
    info: [[...new Array(15), { user: { uid: boundaryUid, base: { name: '仅现代字段' } } }], '无旧数组'],
  }, '101')!
  assert.equal(missingLegacyInfo.sender, '仅现代字段')
  assert.equal(missingLegacyInfo.senderUid, boundaryUid)

  // SUPER_CHAT_MESSAGE with bare >2^53 numeric uid/id and uinfo.base.name fallback
  const rawScJson = `{"cmd":"SUPER_CHAT_MESSAGE","data":{"id":9007199254740995,"uid":${boundaryUid},"price":100,"message":"大整型UID留言","user_info":{"uname":""},"uinfo":{"uid":${boundaryUid},"base":{"name":"SC新版昵称"}}}}`
  const scParsed = readSuperChat(parseBiliJson(rawScJson))!
  assert.equal(scParsed.upstreamId, '9007199254740995')
  assert.equal(scParsed.senderUid, boundaryUid)
  assert.equal(scParsed.sender, 'SC新版昵称')

  // SEND_GIFT with empty uname / zero legacy uid falling back to sender_uinfo.base.name & >2^53 uid
  const rawGiftJson = `{"cmd":"SEND_GIFT","data":{"uid":0,"uname":"","giftName":"告白气球","giftId":31036,"num":1,"sender_uinfo":{"uid":${largeUid},"base":{"name":"礼物新版昵称"}}}}`
  const [gift] = readGifts('SEND_GIFT', (parseBiliJson(rawGiftJson) as { data: Record<string, unknown> }).data)
  assert.equal(gift.sender, '礼物新版昵称')
  assert.equal(gift.senderUid, largeUid)

  // INTERACT_WORD with empty uname & zero legacy uid falling back to uinfo
  const rawEntryJson = `{"cmd":"INTERACT_WORD","data":{"msg_type":1,"uid":0,"uname":"","uinfo":{"uid":${boundaryUid},"base":{"name":"进房新版昵称"}}}}`
  const entry = readRoomEntry('INTERACT_WORD', (parseBiliJson(rawEntryJson) as { data: Record<string, unknown> }).data)!
  assert.equal(entry.sender, '进房新版昵称')
  assert.equal(entry.uid, boundaryUid)

  // Safe integers, floats, and negative numbers stay untouched by parseBiliJson
  const mixed = parseBiliJson('{"safe":3546728190123456,"unsafe":9007199254740993,"float":1.2345678901234567,"neg":-9223372036854775808}') as Record<string, unknown>
  assert.equal(mixed.safe, 3546728190123456)
  assert.equal(mixed.unsafe, '9007199254740993')
  assert.equal(typeof mixed.float, 'number')
  assert.equal(typeof mixed.neg, 'number')
})

test('account setup merges concurrent UID and room edits without accepting stale or over-limit lists', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dd-setup-merge-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const url = await backendHttp(t, createLiveMiddleware(undefined, {
    requireLogin: true, setupDirectory: directory,
    verifySession: async () => ({ status: 200, user: { id: 'alice', name: 'Alice' } }),
  }))
  const put = (body: object, owner = 'alice') => fetch(url + 'setup', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-DD-Account': owner },
    body: JSON.stringify(body),
  })
  const old = { ...defaultSetup, highlightUids: ['10000'] }
  const roomOverrides = { '8101': { size: 26 } }
  const uids = ['10000', '99998']
  const change = (previousHighlightUids: string[], highlightUids: string[]) => ({
    ...old, previousHighlightUids, highlightUids, changedFields: ['highlightUids'],
  })
  assert.equal((await put(old)).status, 200) // Legacy full PUT
  assert.equal((await put(old, 'bob')).status, 409)
  assert.equal((await put({ ...old, changedFields: ['constructor'] })).status, 400)
  const responses = await Promise.all([
    put({ ...old, changedFields: ['roomOverrides'], roomOverrides }),
    put(change(old.highlightUids, uids)),
  ])
  for (const response of responses) assert.equal(response.status, 200)
  const merged = { ...old, roomOverrides, highlightUids: uids }
  assert.deepEqual(await readSetup(directory, 'alice'), merged)
  const stale = await put(change(old.highlightUids, ['10000', '99999']))
  assert.equal(stale.status, 409)
  assert.deepEqual((await stale.json()).setup, merged)

  const oversized = Array.from({ length: maxHighlightUids + 2 }, (_, i) => String(10000 + i))
  assert.equal((await put(change(uids, oversized))).status, 409)
  assert.equal((await put({ ...old, highlightUids: oversized })).status, 409)
  assert.deepEqual(await readSetup(directory, 'alice'), merged)
  // Simulate an existing legacy file. Neither reading nor editing another
  // preference should silently discard people beyond the current limit.
  await writeAccountJson(directory, 'alice', { ...merged, highlightUids: oversized })
  const kept = await put({ ...old, opacity: 80, changedFields: ['opacity'] })
  assert.deepEqual((await kept.json()).setup.highlightUids, oversized)
  const reduced = oversized.slice(1)
  assert.equal((await put(change(oversized, reduced))).status, 200)
  assert.equal((await put(change(reduced, [...reduced.slice(1), '99999']))).status, 409)
  assert.deepEqual((await readSetup(directory, 'alice')).highlightUids, reduced)
  assert.equal((await put(change(reduced, reduced.slice(1)))).status, 200)
  // Both versions of a legitimate legacy list can exceed the previous
  // request byte budget, even when the user is removing one person.
  const legacy = Array.from({ length: 3000 }, (_, i) => '9876543210123456' + String(1000 + i))
  await writeAccountJson(directory, 'alice', { ...old, highlightUids: legacy })
  const shrink = change(legacy, legacy.slice(1))
  assert.ok(Buffer.byteLength(JSON.stringify(shrink)) > 128 * 1024)
  assert.equal((await put(shrink)).status, 200)
  assert.deepEqual((await readSetup(directory, 'alice')).highlightUids, legacy.slice(1))
  assert.equal((await put({ extra: 'x'.repeat(384 * 1024) })).status, 400)
  assert.deepEqual((await readSetup(directory, 'alice')).highlightUids, legacy.slice(1))
  assert.deepEqual(await readSetup(directory, 'bob'), defaultSetup)
})

test('stale room edits merge by room and attribute, including clearing only known overrides', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dd-room-merge-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const url = await backendHttp(t, createLiveMiddleware(undefined, {
    requireLogin: true, setupDirectory: directory,
    verifySession: async () => ({ status: 200, user: { id: 'alice', name: 'Alice' } }),
  }))
  const before = { roomOverrides: { '8101': { speed: 100 } }, watched: { '8100': 'A' },
    styles: { '8101': { color: '#112233', font: 'mono' } }, roomAudioContent: {} }
  const put = (body: object) => fetch(url + 'setup', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-DD-Account': 'alice' },
    body: JSON.stringify({ ...defaultSetup, ...body }),
  })
  assert.equal((await put(before)).status, 200)
  const mask = { changedFields: Object.keys(before), previousRooms: before }
  const result = await Promise.all([
    put({ ...mask, roomOverrides: { '8101': { size: 26, speed: 100 } }, watched: { ...before.watched, '8101': 'B' },
      styles: { '8101': { color: '#456789', font: 'mono' } }, roomAudioContent: { '8101': 'singing' } }),
    put({ ...mask, roomOverrides: { '8101': { opacity: 85, speed: 100 }, '8102': { size: 21 } }, watched: {},
      styles: { '8101': { color: '#112233', font: 'serif' } }, roomAudioContent: { '8102': 'chat' } }),
  ])
  assert.deepEqual(result.map(response => response.status), [200, 200])
  const merged = await readSetup(directory, 'alice')
  assert.deepEqual(merged.roomOverrides, { '8101': { speed: 100, size: 26, opacity: 85 }, '8102': { size: 21 } })
  assert.deepEqual(merged.styles, { '8101': { color: '#456789', font: 'serif' } })
  assert.deepEqual(merged.watched, { '8101': 'B' })
  assert.deepEqual(merged.roomAudioContent, { '8101': 'singing', '8102': 'chat' })
  // A stale reset shouldn't erase an unseen edit to a different property.
  const reset = await put({ changedFields: ['roomOverrides'], previousRooms: before, roomOverrides: {} })
  assert.equal(reset.status, 200)
  assert.deepEqual((await reset.json()).setup.roomOverrides, { '8101': { size: 26, opacity: 85 }, '8102': { size: 21 } })
  assert.equal((await put({ changedFields: ['roomOverrides'], previousRooms: {} })).status, 400)
})

test('validates the OpenVUP session and keeps saved settings isolated by account', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dd-setup-test-'))
  try {
    const request: typeof fetch = async (input, init) => {
      assert.equal(input, 'https://openvup.app/api/account')
      assert.equal(new Headers(init?.headers).get('cookie'), '__Secure-openvup.session_token=fake_test_session')
      return Response.json({ user: { id: 'alice', name: 'Alice' } })
    }
    assert.deepEqual(await session(undefined, request), { status: 401 })
    const cookie = 'unrelated=test; __Secure-openvup.session_token=fake_test_session'
    assert.deepEqual(await session(cookie, request), { status: 200, user: { id: 'alice', name: 'Alice' } })
    assert.deepEqual(await session(cookie, async () => new Response(null, { status: 404 })), { status: 503 })
    const setup = { ...defaultSetup, size: 25, watched: { '101': '主播' } }
    await saveSetup(directory, 'alice', setup)
    assert.deepEqual(await readSetup(directory, 'alice'), setup)
    assert.deepEqual(await readSetup(directory, 'bob'), defaultSetup)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('hasDuplicateRoomName only flags genuinely colliding room display names', () => {
  const list = [
    { biliId: '24101', name: '星野澪' },
    { biliId: '24103', name: '青禾' },
    { biliId: '24104', name: '青禾' },
  ]
  assert.equal(hasDuplicateRoomName(list, '24101'), false)
  assert.equal(hasDuplicateRoomName(list, '24103'), true)
  assert.equal(hasDuplicateRoomName(list, '24104'), true)
  assert.equal(hasDuplicateRoomName(list, '99999'), false)
  assert.equal(hasDuplicateRoomName(list, undefined), false)
})

test('resolveWheelLinesFromLibrary excludes unfilled templates and image-only archive rows', () => {
  const mixed = resolveWheelLinesFromLibrary({
    lines: ['{主播}唱得真好听', '好喜欢《{歌名}》', '{关键词}！'],
    archive: false,
    variables: { 主播: '星野澪', 关键词: '', 歌名: '' },
  })
  assert.deepEqual(mixed, {
    lines: ['星野澪唱得真好听'],
    missingVars: ['歌名', '关键词'],
    skippedMissing: 2,
    skippedImages: 0,
  })

  const imagesOnly = resolveWheelLinesFromLibrary({
    lines: [
      '[/api/dd/live/emote-assets/c6f3177115ef915da729d1b25708b696.png]',
      '[https://i0.hdslb.com/bfs/live/cheer.png]',
      '   ',
    ],
    archive: true,
    variables: { 主播: '星野澪', 关键词: '', 歌名: '' },
  })
  assert.deepEqual(imagesOnly, {
    lines: [],
    missingVars: [],
    skippedMissing: 0,
    skippedImages: 2,
  })
})
