import assert from 'node:assert/strict'
import test from 'node:test'
import type { FragLoadedData } from 'hls.js'
import { biliResume, biliWindow } from '../src/bili-live.ts'
import { admitPlayback, playbackTap } from '../src/dvr-playback.ts'

function playlist(markers: string) {
  return { live: true, startTimeOffset: 0, fragments: [...markers].map((marker, start) => ({
    tagList: [['EXT-BILI-AUX', 'abcd|' + marker + '|0|0']], start, duration: 1, gap: false,
  })) }
}

test('a sliding list starts at the latest keyframe and protects the full preceding GOP', () => {
  const list = playlist('KNNNNNNNNKNN')
  list.fragments[8].duration = 1 / 3
  list.fragments[9].start = 8 + 1 / 3
  assert.deepEqual(biliWindow(list), { start: 8 + 1 / 3, history: 10, ahead: 4 })
  assert.equal(biliWindow({ ...list, startTimeOffset: -3 })?.start, undefined)
  assert.equal(biliWindow({ ...list, live: false }), undefined)
  list.fragments[9].gap = true
  assert.equal(biliWindow(list), undefined)
  assert.equal(biliWindow(playlist('NNN')), undefined)
  assert.equal(biliWindow(playlist('K?N')), undefined)
  assert.deepEqual(biliWindow(playlist('K' + 'N'.repeat(100))), { start: 0, history: 20, ahead: 10 })
})

test('backtracking does not replace the recording, even at capacity; gaps and variant changes do', async t => {
  const paths: string[][] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    paths.push(url.split('/').slice(-2))
    return new Response(null, { status: 204 })
  })
  const tap = playbackTap('171')
  admitPlayback(['171'])
  t.after(() => { tap.close(); admitPlayback([]) })
  const push = (sn: number, cc = 0, level = 0) => tap.push({
    frag: { type: 'main', stats: { aborted: false }, sn, level, cc },
    payload: new ArrayBuffer(40),
  } as FragLoadedData)
  const drain = () => new Promise(resolve => setImmediate(resolve))
  push(40)
  push(41)
  push(38)
  push(41)
  await drain()
  push(39)
  push(42)
  await drain()
  push(44)
  await drain()
  push(1, 1)
  await drain()
  push(1, 1, 1)
  await drain()
  assert.deepEqual(paths.map(([, seq]) => seq), ['0', '1', '2', '0', '0', '0'])
  assert.equal(new Set(paths.slice(0, 3).map(([id]) => id)).size, 1)
  assert.equal(new Set(paths.map(([id]) => id)).size, 4)
})

test('resume preserves buffered seeks but loads the keyframe for missing video', () => {
  const list = playlist('KNNNNNNNNKNNNN')
  const range = { length: 1, start: () => 1, end: () => 8 }
  assert.equal(biliResume(list, range, 6), 6)
  assert.equal(biliResume(list, range, 12), 9)
  assert.equal(biliResume(playlist('NNNN'), range, 12), 12)
})

test('a burst during startup stays ordered in two bounded uploads without a relay restart', async t => {
  const bodies: Blob[] = []
  let release!: () => void
  const slow = new Promise<void>(resolve => { release = resolve })
  t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
    bodies.push(init.body as Blob)
    if (bodies.length === 1) await slow
    return new Response(null, { status: 204 })
  })
  const tap = playbackTap('171')
  admitPlayback(['171'])
  t.after(() => { release(); tap.close(); admitPlayback([]) })
  for (const sn of [10, 11, 12, 10, 11, 13, 14]) {
    const payload = Uint8Array.of(sn).buffer
    tap.push({ frag: { type: 'main', stats: { aborted: false }, sn, level: 0, cc: 0 }, payload } as FragLoadedData)
    structuredClone(payload, { transfer: [payload] })
  }
  assert.equal(bodies.length, 1)
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bodies.length, 2)
  assert.deepEqual(Array.from(new Uint8Array(await bodies[0].arrayBuffer())), [10])
  assert.deepEqual(Array.from(new Uint8Array(await bodies[1].arrayBuffer())), [11, 12, 13, 14])
})

test('a busy receiver drops the queued body and respects the existing fallback cooldown', async t => {
  const calls: string[] = []
  let now = 100
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url)
    return new Response(null, { status: calls.length === 1 ? 503 : 204 })
  })
  const tap = playbackTap('171')
  admitPlayback(['171'])
  t.after(() => { tap.close(); admitPlayback([]) })
  const push = (sn: number) => tap.push({
    frag: { type: 'main', stats: { aborted: false }, sn, level: 0, cc: 0 },
    payload: new ArrayBuffer(32),
  } as FragLoadedData)
  push(1)
  push(2)
  await new Promise(resolve => setImmediate(resolve))
  now += 59000
  push(3)
  assert.equal(calls.length, 1)
  now += 1000
  push(4)
  assert.equal(calls.length, 2)
  assert.notEqual(calls[0], calls[1])
  assert.ok(calls.every(path => path.endsWith('/0')))
})

test('media received before its init waits for the matching header across an HLS worker transfer', async t => {
  const bodies: Blob[] = []
  t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
    bodies.push(init.body as Blob)
    return new Response(null, { status: 204 })
  })
  const tap = playbackTap('171')
  admitPlayback(['171'])
  t.after(() => { tap.close(); admitPlayback([]) })
  const base = { type: 'main', stats: { aborted: false }, level: 0, cc: 0 }
  const old = { ...base, sn: 'initSegment' }
  const next = { ...base, sn: 'initSegment' }
  function send(frag: object, byte: number) {
    const payload = Uint8Array.of(byte).buffer
    tap.push({ frag, payload } as FragLoadedData)
    structuredClone(payload, { transfer: [payload] })
  }
  send(old, 1)
  send({ ...base, sn: 17, initSegment: next }, 3)
  send(old, 1)
  assert.equal(bodies.length, 0)
  send(next, 2)
  assert.equal(bodies.length, 1)
  assert.deepEqual(Array.from(new Uint8Array(await bodies[0].arrayBuffer())), [2, 3])
})
