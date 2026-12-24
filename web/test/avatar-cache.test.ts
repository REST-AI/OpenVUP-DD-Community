import assert from 'node:assert/strict'
import test from 'node:test'
import { AvatarCache, maxAvatarBatchSize, maxAvatarCacheEntries } from '../src/avatar-cache.ts'

function waitTicks(ms = 10) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

test('AvatarCache does not permanently negative-cache on abort, timeout, or non-200 and recovers on retry', async () => {
  const avatarA = 'https://i0.hdslb.com/bfs/face/recover-a.png'
  const avatarB = 'https://i0.hdslb.com/bfs/face/recover-b.png'
  const avatarC = 'https://i0.hdslb.com/bfs/face/recover-c.png'
  let mode: 'hang-abort' | 'timeout' | 'http-500' | 'ok' = 'hang-abort'
  const requests: string[][] = []
  let abortedSignals = 0

  const cache = new AvatarCache({
    timeoutMs: 30,
    fetchImpl: async (input, init) => {
      const url = new URL(input, 'http://127.0.0.1:4173')
      const rooms = (url.searchParams.get('rooms') ?? '').split(',').filter(Boolean)
      requests.push(rooms)
      if (mode === 'hang-abort' || mode === 'timeout') {
        return new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            abortedSignals += 1
            reject(init?.signal?.reason ?? new DOMException('Aborted', 'AbortError'))
          }
          if (init?.signal?.aborted) onAbort()
          else init?.signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      if (mode === 'http-500') {
        return new Response('upstream error', { status: 500 })
      }
      return Response.json({
        avatars: {
          '1001': avatarA,
          '1002': avatarB,
          '1003': avatarC,
        },
      })
    },
  })

  // 1. Caller unmounts while request is in flight -> abort does NOT negative-cache 1001.
  const unsub1 = cache.subscribe(['1001'])
  assert.deepEqual(requests[0], ['1001'])
  unsub1()
  await waitTicks(15)
  assert.equal(abortedSignals, 1)
  assert.equal(cache.read('1001'), undefined)

  // 2. Timeout does NOT negative-cache 1002.
  mode = 'timeout'
  const unsub2 = cache.subscribe(['1002'])
  await waitTicks(60)
  unsub2()
  assert.equal(cache.read('1002'), undefined)

  // 3. HTTP 500 does NOT negative-cache 1003.
  mode = 'http-500'
  const unsub3 = cache.subscribe(['1003'])
  await waitTicks(15)
  unsub3()
  assert.equal(cache.read('1003'), undefined)

  // 4. Subsequent subscriber retries all three and resolves cleanly.
  mode = 'ok'
  let notifications = 0
  const stopListen = cache.onChange(() => { notifications += 1 })
  const unsubRetry = cache.subscribe(['1001', '1002', '1003'])
  await waitTicks(15)
  assert.equal(cache.read('1001'), avatarA)
  assert.equal(cache.read('1002'), avatarB)
  assert.equal(cache.read('1003'), avatarC)
  assert.equal(notifications, 1)
  unsubRetry()
  stopListen()
})

test('AvatarCache preserves shared pending across callers and synchronous resubscribes without aborting', async () => {
  const avatarA = 'https://i0.hdslb.com/bfs/face/shared-a.png'
  const avatarB = 'https://i0.hdslb.com/bfs/face/shared-b.png'
  const requests: string[][] = []
  const resolvers: Array<() => void> = []
  let aborted = 0

  const cache = new AvatarCache({
    fetchImpl: async (input, init) => {
      const url = new URL(input, 'http://127.0.0.1:4173')
      const rooms = (url.searchParams.get('rooms') ?? '').split(',').filter(Boolean)
      requests.push(rooms)
      return new Promise<Response>((resolve, reject) => {
        const onAbort = () => {
          aborted += 1
          reject(new DOMException('Aborted', 'AbortError'))
        }
        init?.signal?.addEventListener('abort', onAbort, { once: true })
        resolvers.push(() => {
          init?.signal?.removeEventListener('abort', onAbort)
          const map: Record<string, string> = {}
          if (rooms.includes('2001')) map['2001'] = avatarA
          if (rooms.includes('2002')) map['2002'] = avatarB
          resolve(Response.json({ avatars: map }))
        })
      })
    },
  })

  // Caller A starts fetching 2001.
  const unsubA = cache.subscribe(['2001'])
  assert.deepEqual(requests, [['2001']])

  // Caller B shares pending 2001 and adds 2002 -> only 2002 is newly fetched.
  const unsubB = cache.subscribe(['2001', '2002'])
  assert.deepEqual(requests, [['2001'], ['2002']])

  // Caller A unsubscribes while 2001 is in flight -> Caller B still needs 2001, so NO abort!
  unsubA()
  await waitTicks(10)
  assert.equal(aborted, 0)

  // Effect-style synchronous resubscribe on Caller B (e.g. list grows) also avoids aborting in-flight batches.
  unsubB()
  const unsubB2 = cache.subscribe(['2001', '2002'])
  await waitTicks(10)
  assert.equal(aborted, 0)
  assert.equal(requests.length, 2)

  // Resolving both batches delivers both avatars.
  while (resolvers.length) resolvers.shift()!()
  await waitTicks(10)
  assert.equal(cache.read('2001'), avatarA)
  assert.equal(cache.read('2002'), avatarB)
  unsubB2()
})

test('AvatarCache validates room IDs, deduplicates, chunks to <= maxRequestedRooms, and retries omitted rooms on partial 200', async () => {
  const requests: string[][] = []
  let serveMissing = false

  const cache = new AvatarCache({
    fetchImpl: async input => {
      const url = new URL(input, 'http://127.0.0.1:4173')
      const rooms = (url.searchParams.get('rooms') ?? '').split(',').filter(Boolean)
      requests.push(rooms)
      const avatars: Record<string, string> = {}
      for (const id of rooms) {
        if (id === '3001' && !serveMissing) continue
        avatars[id] = `https://i0.hdslb.com/bfs/face/${id}.png`
      }
      return Response.json({ avatars })
    },
  })

  // 40 valid distinct rooms + duplicates + invalid IDs -> chunked into 32 + 8 (never > 32).
  const fortyRooms = Array.from({ length: 40 }, (_, i) => String(3001 + i))
  const unsub = cache.subscribe(['bad-id', '', '3001', ...fortyRooms, '3002', '0invalid'])
  await waitTicks(15)
  assert.equal(requests.length, 2)
  assert.equal(requests[0].length, maxAvatarBatchSize)
  assert.equal(requests[1].length, 8)
  assert.ok(requests.every(batch => batch.length <= maxAvatarBatchSize))
  assert.equal(cache.read('3002'), 'https://i0.hdslb.com/bfs/face/3002.png')
  assert.equal(cache.read('3040'), 'https://i0.hdslb.com/bfs/face/3040.png')
  assert.equal(cache.read('3001'), undefined)
  unsub()

  // Omitted room 3001 from partial 200 is not negative-cached and recovers on the next subscription.
  serveMissing = true
  const unsubRetry = cache.subscribe(['3001', '3002'])
  await waitTicks(15)
  assert.equal(requests.length, 3)
  assert.deepEqual(requests[2], ['3001'])
  assert.equal(cache.read('3001'), 'https://i0.hdslb.com/bfs/face/3001.png')
  unsubRetry()

  // prime() stores valid direct URLs and rejects untrusted hosts.
  assert.equal(cache.prime([
    { id: '9001', avatar: 'https://i0.hdslb.com/bfs/face/direct.png' },
    { id: '9002', avatar: 'https://evil.example/face.png' },
  ]), true)
  assert.equal(cache.read('9001'), 'https://i0.hdslb.com/bfs/face/direct.png')
  assert.equal(cache.read('9002'), undefined)
})

test('AvatarCache bounds success cache with insertion eviction', async () => {
  assert.equal(maxAvatarCacheEntries, 1024)
  const cache = new AvatarCache({
    maxEntries: 2,
    fetchImpl: async input => {
      const url = new URL(input, 'http://127.0.0.1:4173')
      const rooms = (url.searchParams.get('rooms') ?? '').split(',').filter(Boolean)
      const avatars: Record<string, string> = {}
      for (const id of rooms) {
        avatars[id] = `https://i0.hdslb.com/bfs/face/${id}.png`
      }
      return Response.json({ avatars })
    },
  })

  cache.prime([
    { id: '4001', avatar: 'https://i0.hdslb.com/bfs/face/4001.png' },
    { id: '4002', avatar: 'https://i0.hdslb.com/bfs/face/4002.png' },
  ])
  assert.equal(cache.read('4001'), 'https://i0.hdslb.com/bfs/face/4001.png')
  assert.equal(cache.read('4002'), 'https://i0.hdslb.com/bfs/face/4002.png')

  // Inserting a 3rd entry evicts the oldest inserted entry (4001).
  const unsub = cache.subscribe(['4003'])
  await waitTicks(15)
  assert.equal(cache.read('4001'), undefined)
  assert.equal(cache.read('4002'), 'https://i0.hdslb.com/bfs/face/4002.png')
  assert.equal(cache.read('4003'), 'https://i0.hdslb.com/bfs/face/4003.png')
  unsub()
})
