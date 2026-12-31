import { hostProfile, readUidDetails } from '../src/uid-profile.ts'
import { createRoomSources } from '../server/dd-room-sources.ts'
import { parseDDFocusBusMessage } from '../src/dd-focus-bus.ts'
import { readChannel, UpstreamError } from '../server/bilibili.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { backendHttp } from './backend-http.ts'

test('public name requires one exact UID, keeps offline names and creates no session events', async t => {
  const long = '91234567891234567890'
  const calls: string[] = []
  const base = await backendHttp(t, createLiveMiddleware(undefined, {
    requireLogin: true,
    verifySession: async () => ({ status: 200, user: { id: 'alice', name: '测试' } }),
    async readApi(path) {
      const url = new URL(path)
      assert.equal(url.pathname, '/room/v1/Room/get_status_info_by_uids')
      const ids = url.searchParams.getAll('uids[]')
      assert.equal(ids.length, 1)
      calls.push(ids[0])
      if (ids[0] === '1') return {}
      if (ids[0] === '2') return { 2: { uid: 3, uname: '错配昵称' } }
      if (ids[0] === '3') throw new UpstreamError('rate limited', true, true)
      if (ids[0] === '4') return { 4: { uname: '缺少 UID' } }
      if (ids[0] === '5') return { 5: { uid: Number(long), uname: '非精确 UID' } }
      return { [long]: { uid: long, uname: ' 离线样本 ', live_status: 0, room_id: 123, face: 'private' } }
    },
  }))
  const endpoint = base + 'engine/public-profile'
  const post = (uid: unknown, account = 'alice') => fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DD-Account': account }, body: JSON.stringify({ uid }),
  })
  assert.equal((await post(long, 'bob')).status, 409)
  for (const id of [[long], Number(long), '11,22', '0', '', '12a']) assert.equal((await post(id)).status, 400)
  assert.deepEqual(calls, [])
  assert.deepEqual(await (await post(long)).json(), { uid: long, name: '离线样本' })
  assert.deepEqual(await (await post('1')).json(), { uid: '1' })
  for (const id of ['2', '4', '5']) assert.equal((await post(id)).status, 502)
  assert.equal((await post('3')).status, 429)
  assert.equal((await post(long)).status, 429)
  assert.deepEqual(calls, [long, '1', '2', '4', '5', '3'])
  assert.deepEqual(await (await fetch(base + 'engine/uid/' + long)).json(), { found: false })
})

test('public lookup bounds concurrent reads and cancels abandoned requests', async t => {
  let running = 0
  let bothStarted!: () => void, bothStopped!: () => void
  const both = new Promise<void>(resolve => { bothStarted = resolve })
  const stopped = new Promise<void>(resolve => { bothStopped = resolve })
  const base = await backendHttp(t, createLiveMiddleware(undefined, {
    async readApi(_path, signal) {
      if (++running === 2) bothStarted()
      await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }))
      if (--running === 0) bothStopped()
      return {}
    },
  }))
  const controller = new AbortController()
  t.after(() => controller.abort())
  const post = () => fetch(base + 'engine/public-profile', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"uid":"12345"}',
    signal: controller.signal,
  })
  const requests = Promise.allSettled([post(), post()])
  await both
  assert.equal((await post()).status, 429)
  controller.abort()
  await requests
  await stopped
  assert.equal(running, 0)
})

const face = 'https://i0.hdslb.com/bfs/face/host.jpg'

test('a silent host can be found by exact UID only in the DD account that saw the channel', async t => {
  const calls: string[] = []
  const uid = '91234567891234567890'
  const base = await backendHttp(t, createLiveMiddleware(undefined, {
    requireLogin: true,
    async verifySession(cookie) {
      const id = cookie?.match(/^test=(alpha|beta)$/)?.[1]
      return id ? { status: 200, user: { id, name: id } } : { status: 401 }
    },
    async readApi(path) {
      const resource = new URL(path).pathname.split('/').pop()!
      calls.push(resource)
      if (resource === 'getRoomPlayInfo') return { room_id: 901, uid, live_status: 0 }
      if (resource === 'getRoomBaseInfo') return { by_room_ids: { 901: { uid, uname: '离线电台', face: face + '?test=1' } } }
      throw Error('Unexpected platform read')
    },
  }))
  const get = async (path: string, account = 'alpha') => {
    const res = await fetch(base + path, { headers: { Cookie: 'test=' + account, 'X-DD-Account': account } })
    assert.equal(res.status, 200)
    return res.json()
  }
  await get('channels?rooms=9')
  const profile = { uid, name: '离线电台', avatar: face }
  assert.deepEqual(await get('engine/uid/' + uid), { found: false, profile })
  assert.deepEqual(await get('engine/uid/' + uid, 'beta'), { found: false })
  assert.deepEqual(await get('engine/uid/901'), { found: false })
  assert.deepEqual(await get('engine/uid/9'), { found: false })
  assert.equal((await get('engine/search?q=SC')).totalMatched, 0)
  assert.deepEqual(calls.sort(), ['getRoomBaseInfo', 'getRoomPlayInfo'])
})

test('a trusted avatar response can supplement only its own host, even after room reassignment', async t => {
  let ownerUid = '401'
  const base = await backendHttp(t, createLiveMiddleware(undefined, {
    async readChannel({ id }) { return { id, ownerUid, name: '同名电台', title: '', live: false } },
    async readApi() { return { info: { uid: '401', face } } },
  }))
  const get = async (path: string) => (await fetch(base + path)).json()
  await get('channels?rooms=99')
  await get('avatars?rooms=99')
  assert.deepEqual((await get('engine/uid/401')).profile, { uid: '401', name: '同名电台', avatar: face })
  ownerUid = '402'
  await get('channels?rooms=99')
  await get('avatars?rooms=99')
  assert.deepEqual(await get('engine/uid/401'), { found: false })
  assert.deepEqual((await get('engine/uid/402')).profile, { uid: '402', name: '同名电台' })
})

test('channel metadata cannot attach a conflicting host name or photo to the playback UID', async t => {
  const base = await backendHttp(t, createLiveMiddleware(undefined, {
    async readApi(path) {
      if (path.includes('getRoomPlayInfo')) return { room_id: 901, uid: 777, live_status: 0 }
      if (path.includes('getRoomBaseInfo')) return { by_room_ids: { 901: { uid: 888, uname: '另一位', face } } }
      return { info: { uid: '888', uname: '另一位', face } }
    },
  }))
  await (await fetch(base + 'channels?rooms=901')).json()
  for (const uid of ['777', '888']) assert.deepEqual(await (await fetch(base + 'engine/uid/' + uid)).json(), { found: false })
})

test('manual verification filters avatar fields and accepts partial but never mismatched profiles', async t => {
  const base = await backendHttp(t, createLiveMiddleware(undefined, {
    async readApi() {
      return {
        11: { uid: 11, uname: '本人', face: face.replace('https:', '') + '?a=1#test' },
        12: { uid: 12, uname: '暂无昵称', uface: face },
        13: { uid: 13, face: 'https://not-hdslb.example/bfs/face/a.jpg' },
        14: { uid: 15, face },
      }
    },
  }))
  const post = (uid: string) => fetch(base + 'engine/public-profile', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid }),
  })
  assert.deepEqual(await (await post('11')).json(), { uid: '11', name: '本人', avatar: face })
  assert.deepEqual(await (await post('12')).json(), { uid: '12', avatar: face })
  assert.deepEqual(await (await post('13')).json(), { uid: '13' })
  assert.equal((await post('14')).status, 502)
})

test('a missing playback UID cannot splice a directory host together with another owner’s avatar', async () => {
  const room = await readChannel({ id: '9901', ownerUid: '12345', name: '主播甲', title: '' }, false, async path => {
    if (path.includes('getRoomPlayInfo')) return { room_id: 9901, live_status: 0 }
    return { by_room_ids: { 9901: { uid: 56789, uname: '主播乙', face } } }
  })
  assert.equal(room.name, '主播甲')
  assert.equal(room.ownerUid, '12345')
  assert.equal(room.avatar, undefined)
})

test('a name from an earlier anonymous lookup is not proof of a later owner’s identity', () => {
  const sources = createRoomSources()
  sources.remember({ id: '44', name: '同名电台', avatar: face })
  sources.remember({ id: '44', ownerUid: '666' })
  assert.equal(sources.profile('666'), undefined)
  sources.remember({ id: '44', ownerUid: '666', name: '房 44', avatar: face })
  assert.equal(sources.profile('666')?.name, undefined)
  sources.remember({ id: '44', ownerUid: '666', name: '电台甲' })
  assert.deepEqual(sources.profile('666'), { uid: '666', name: '电台甲', avatar: face })
  for (let i = 1001; i <= 1600; i++) sources.remember({ id: String(i), ownerUid: String(i), name: '其他' })
  assert.equal(sources.profile('666'), undefined)
})

test('the secondary display preserves public host names and never presents aliases as UID names', () => {
  const sync = parseDDFocusBusMessage({ type: 'rooms-sync', senderId: 'sample', workspaceMode: 'wall', biliRooms: [
    { id: '91', name: '我的备注', ownerName: '电台甲', ownerUid: '123', avatar: face },
    { id: '92', name: '另一个备注', ownerName: '', ownerUid: '456', avatar: 'data:image/png,unsafe' },
  ] })
  assert.ok(sync?.type === 'rooms-sync')
  assert.equal(sync.biliRooms[0].name, '我的备注')
  assert.deepEqual(hostProfile(sync.biliRooms[0]), { uid: '123', name: '电台甲', avatar: face })
  assert.equal(hostProfile(sync.biliRooms[1]), undefined)
})

test('a mismatched host profile never discards genuine viewer activity or supplies an avatar', () => {
  const uid = '123'
  const profile = { uid: '999', name: '房主', avatar: face }
  const footprint = { uid, names: ['听众'], rooms: [], recentEvents: [], firstSeenAt: 1, lastSeenAt: 2,
    totalAmountRmb: 0, totalDanmakuCount: 1 }
  assert.deepEqual(readUidDetails(uid, { found: true, footprint, profile }, true), { footprint })
  assert.throws(() => readUidDetails(uid, { found: false, profile }, true), /不符/)
})
