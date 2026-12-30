import { UpstreamError } from '../server/bilibili.ts'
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
