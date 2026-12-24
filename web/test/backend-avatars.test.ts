import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { backendHttp } from './backend-http.ts'

test('avatars endpoint caches resolved Bilibili avatars per room and omits missing entries', async t => {
  const calls: string[] = []
  const faces: Record<string, string | null> = {
    '101': 'https://i0.hdslb.com/bfs/face/room101.jpg',
    '102': null,
    '103': 'https://i0.hdslb.com/bfs/face/room103.jpg',
  }
  const url = await backendHttp(t, createLiveMiddleware(undefined, {
    roomAvatar: async id => {
      calls.push(id)
      if (id === '103' && calls.filter(room => room === id).length === 1) throw new Error('Temporary upstream failure')
      return faces[id] ?? null
    },
  }))

  const first = await fetch(`${url}avatars?rooms=101,102`)
  assert.equal(first.status, 200)
  assert.deepEqual(await first.json(), {
    avatars: { '101': 'https://i0.hdslb.com/bfs/face/room101.jpg' },
  })
  assert.deepEqual(calls.sort(), ['101', '102'])

  const second = await fetch(`${url}avatars?rooms=101`)
  assert.equal(second.status, 200)
  assert.deepEqual(await second.json(), {
    avatars: { '101': 'https://i0.hdslb.com/bfs/face/room101.jpg' },
  })
  assert.equal(calls.length, 2)

  const partial = await fetch(`${url}avatars?rooms=101,103`)
  assert.equal(partial.status, 200)
  assert.deepEqual(await partial.json(), { avatars: { '101': faces['101'] } })
  const recovered = await fetch(`${url}avatars?rooms=103`)
  assert.equal(recovered.status, 200)
  assert.deepEqual(await recovered.json(), { avatars: { '103': faces['103'] } })
})
