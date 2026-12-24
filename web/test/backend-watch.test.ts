import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { backendHttp } from './backend-http.ts'

test('watch SSE sends confirmed room changes without treating an upstream failure as offline', { timeout: 8000 }, async t => {
  let live: boolean | null = false
  let observations = 0
  const url = await backendHttp(t, createLiveMiddleware(undefined, { watchIntervalMs: 15,
    roomStatus: async id => { assert.equal(id, '101'); observations++; return live },
  }))
  const lifetime = new AbortController()
  t.after(() => lifetime.abort())
  const response = await fetch(`${url}watch?rooms=101`, { signal: lifetime.signal })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type')!, /^text\/event-stream/)
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  async function next(event: string) {
    for (;;) {
      const end = buffer.indexOf('\n\n')
      if (end < 0) {
        const chunk = await reader.read()
        assert(!chunk.done)
        buffer += chunk.value
        continue
      }
      const frame = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const prefix = `event: ${event}\ndata: `
      if (frame.startsWith(prefix)) return JSON.parse(frame.slice(prefix.length))
    }
  }
  try {
    assert.deepEqual((await next('snapshot')).states, { '101': null })
    assert.equal((await next('status')).live, false)
    live = true
    assert.equal((await next('status')).live, true)
    live = null
    const prior = observations
    while (observations === prior) await new Promise(resolve => setTimeout(resolve, 5))
    live = false
    const stopped = await next('status')
    assert.equal(stopped.live, false)
    assert.equal(stopped.roomId, '101')
    assert.equal(typeof stopped.observedAt, 'number')
  } finally {
    await reader.cancel()
  }
})
