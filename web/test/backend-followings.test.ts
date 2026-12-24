import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createFollowedAccounts } from '../server/followed-accounts.ts'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { backendHttp } from './backend-http.ts'

test('authenticated following backups are account isolated, switch across devices and cannot be resurrected by a late refresh', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dd-followings-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const url = await backendHttp(t, createLiveMiddleware(undefined, {
    setupDirectory: directory,
    verifySession: async cookie => {
      if (!cookie) return { status: 401 }
      const id = cookie.startsWith('alice-') ? 'alice' : 'bob'
      return { status: 200, user: { id, name: id } }
    },
  }))
  const request = (path: string, device: string, method = 'GET', payload?: unknown) => fetch(`${url}followings${path}`, {
    method, headers: { Cookie: device, 'Content-Type': 'application/json', 'X-DD-Account': device.split('-')[0] },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  })
  const anchor = { id: '101', name: '测试主播', title: '', live: null, popularity: null }
  const search = (device: string) => fetch(`${url}search?scope=following&q=${encodeURIComponent('测试')}`, { headers: { Cookie: device } })
  assert.equal((await request('', '')).status, 401)
  assert.equal((await request('', 'alice-a', 'POST', { uid: '15', name: '测试账号一', anchors: [anchor] })).status, 201)
  assert.equal((await request('', 'alice-b', 'POST', { uid: '16', name: '测试账号二', anchors: [] })).status, 201)
  let state = await (await request('', 'alice-a')).json()
  assert.equal(state.activeUid, '15')
  assert.equal((await search('')).status, 401)
  assert.deepEqual(await (await search('alice-b')).json(), { anchors: [anchor], hasMore: false })
  assert.deepEqual(await (await search('bob-a')).json(), { anchors: [], hasMore: false })
  assert.deepEqual(state.active.autoJoin, [])
  assert.equal(state.active.autoJoinReviewed, false)
  const second = await (await request('/active', 'alice-b', 'PUT', { uid: '16' })).json()
  assert.equal(second.activeUid, '16')
  assert.equal((await (await request('', 'alice-a')).json()).activeUid, '16')
  assert.deepEqual(await (await search('alice-a')).json(), { anchors: [], hasMore: false })
  assert.deepEqual((await (await request('', 'bob-a')).json()).profiles, [])
  assert.equal((await request('/active', 'bob-a', 'PUT', { uid: '15' })).status, 404)

  state = await (await request('/active', 'alice-a', 'PUT', { uid: '15' })).json()
  const { bindingId, revision } = state.active
  const saved = await request('/15/auto-join', 'alice-a', 'PUT', { bindingId, revision, roomIds: ['101'] })
  assert.equal(saved.status, 200)
  const profile = (await saved.json()).active
  assert.deepEqual(profile.autoJoin, ['101'])
  const refresh = { bindingId, revision: profile.revision, anchors: [anchor] }
  const concurrent = await Promise.all(['alice-a', 'alice-b'].map(device => request('/15/snapshot', device, 'PUT', refresh)))
  assert.deepEqual(concurrent.map(result => result.status).sort(), [200, 409])
  await Promise.all(concurrent.map(result => result.arrayBuffer()))
  const current = (await createFollowedAccounts(directory).get('alice')).active!
  assert.equal((await request('/15', 'alice-b', 'DELETE', { bindingId, revision: current.revision })).status, 200)
  const unlinked = await (await request('', 'alice-a')).json()
  assert.equal(unlinked.activeUid, null)
  assert.deepEqual(unlinked.profiles.map((item: { uid: string }) => item.uid), ['16'])
  assert.equal((await request('/15/snapshot', 'alice-a', 'PUT', refresh)).status, 409)
  const restored = await request('', 'alice-a', 'POST', { uid: '15', name: '重新绑定', anchors: [] })
  assert.equal(restored.status, 201)
  const profiles = (await restored.json()).profiles
  assert.notEqual(profiles.find((item: { uid: string }) => item.uid === '15').bindingId, bindingId)
  assert.equal((await request('/15/snapshot', 'alice-a', 'PUT', refresh)).status, 409)
})
