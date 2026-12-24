import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { selectRecentJS, wasmSelector } from '../src/danmaku-admission.ts'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { backendHttp } from './backend-http.ts'

test('the compiled scheduler and fallback keep priority, quiet rooms and the latest messages in feed order', async () => {
  const binary = await readFile(new URL('../src/wasm/danmaku-admission.wasm', import.meta.url))
  const select = wasmSelector((await WebAssembly.instantiate(binary)).instance)
  const batch = Uint8Array.from([32, 1, 2, ...Array<number>(400).fill(0), 3, 0])
  const chosen = Array.from(select(batch, 6), (keep, i) => keep ? i : -1).filter(i => i >= 0)
  assert.deepEqual(chosen, [0, 1, 2, 402, 403, 404])
  for (const length of [1, 32, 97, 256, 4096, 4100]) {
    const rooms = Uint8Array.from({ length }, (_, i) => (i % 11 < 7 ? 0 : i % 32) | (i % 95 === 1 ? 32 : 0))
    for (const budget of [0, 1, 8, 32, 180, 300]) {
      assert.deepEqual([...select(rooms, budget)], [...selectRecentJS(rooms, budget)])
    }
  }
})

test('SSE batches retain order across paid messages and flush the tail without more traffic', { timeout: 5000 }, async t => {
  const base = await backendHttp(t, createLiveMiddleware((_id, sink) => {
    for (let i = 0; i < 100; i++) sink.message({ text: String(i) })
    sink.superChat({ text: 'SC', amount: 30, upstreamId: 'sc1', sender: undefined, medal: undefined })
    sink.message({ text: 'tail' })
  }))
  const lifetime = new AbortController()
  try {
    const response = await fetch(base + 'feed?rooms=1&batch=1', { signal: lifetime.signal })
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    let text = ''
    while (!text.includes('"tail"')) {
      const chunk = await reader.read()
      assert.equal(chunk.done, false)
      text += chunk.value
    }
    const rows = text.split('\n\n').filter(s => s.startsWith('event: danmaku') || s.startsWith('event: superchat'))
    assert.deepEqual(rows.map(s => s.split('\n')[0]), ['event: danmaku-batch', 'event: danmaku-batch', 'event: superchat', 'event: danmaku-batch'])
    const data = rows.map(s => JSON.parse(s.split('\ndata: ')[1]))
    assert.deepEqual(data.slice(0, 2).flat().map(m => m.text), Array.from({length:100}, (_, i) => String(i)))
    assert.equal(data[2].amount, 30)
    assert.equal(data[3][0].text, 'tail')
  } finally { lifetime.abort() }
})
